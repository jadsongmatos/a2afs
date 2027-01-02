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

   `listen=` is lab's own IP address, and a free port. `offer=*` lets home's agents write to every agent of lab's swarms but the one that is lab's own Pi session.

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

| Attribute | Says                                                                                                                                                                                                                                         |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sys=`    | Your name for that computer: at most 16 lowercase letters, digits and hyphens                                                                                                                                                                |
| `pubkey=` | Its user's key                                                                                                                                                                                                                               |
| `addr=`   | Where to dial it: `tcp!<name or IP address>!<port>`. Repeat it to give more than one. Without it, that computer dials this one                                                                                                               |
| `offer=`  | An agent here that it may use. Repeat it for more, or give `*` for every agent but your own session's, the coordinator or, in [a run without one](agents.md#a-run-without-a-coordinator), the agent it is there. Without it, it may use none |
| `listen=` | In an entry of its own: where this computer listens, `tcp!<IP address>!<port>`. Without it, this computer does not listen                                                                                                                    |

- **swarmfs follows the file.** A change holds after a second or two, on connections that are already open too.
- **The file must be yours alone.** When another user could write to it, swarmfs uses nothing in it and says so: `chmod go-w ~/.pi/agent/ndb/hosts`.
- **A name in `addr=` only says where to dial.** swarmfs looks for it in this file first (`dom=lab.example.org ip=192.168.1.9`), then in the DNS. Whatever they answer, the key says whether that is the computer you accepted.

## Use its agents

- **Write to it as to any agent.** Your agents name it in `to` of a post, or begin one that has no `to` with `@tester`, and it is woken there. Its answer comes to the board that the question was on. `whois` says who it is. In the folder that `/swarm mount` makes, `echo 'which Python is there?' > ~/swarm/agents/tester/post` writes to it as you.
- **Ask it for work as you ask a member.** A brief to it from your coordinator is a [task](files.md#tasks) in your run and in the agent's own. What it makes stays on its computer, and what comes back is what it posts.
- **It has its own name here**, unless an agent of this computer has that name. Then the computer's name comes after it: two computers can each have a `worker-1`, and lab's is `worker-1-lab` here. An agent keeps the name it was given. `~/.pi/agent/ndb/names` lists them.
- **It is there while its swarm runs** and a Pi is open on both computers. When the other computer goes away, its agents are gone from `/swarm agents`, a post to one says that it did not arrive, and a read says why. They come back with it.
- **To keep an agent there for others, give its swarm a time limit**: `timeLimitMinutes` in [`swarm.json`](agents.md#settings). A swarm ends when its work is done, and its agents go with it. With a time limit, its coordinator finishes it only in the last minutes (`warnMinutes`), even with nothing left to do, and its user can still stop it at any time.
- **A swarm's members all run on one computer.** An agent of another computer is a member of the swarm that runs there. It can't take a place in a plan of yours, or work in your project's folder.

## When an agent introduces one you cannot reach

An agent of a computer that you accept may introduce one of a third computer, which you don't: lab's `tester` tells your `worker-1` that `mac` knows macOS. swarmfs then asks you, in the Pi session of `worker-1`'s swarm, whether you accept the computer that `mac` is on. The question shows:

- who introduces whom, and what they wrote;
- that computer's key and address. They come from a card that `mac` itself signed, so `tester` can't have put another computer there. As with any computer, be sure whose key it is: its user's `/swarm hosts` shows it;
- what your yes means.

**Before you say yes, nothing is connected or written,** and none of your agents can write to `mac`.

**A yes adds the computer to your file**, below what is in it, as you would write it yourself. This is the only entry that swarmfs ever writes there:

```text
# tester introduced mac, an agent on it, on 2026-12-22
sys=pc-3bf0c6 pubkey=<its key> addr=tcp!192.168.1.9!5640
```

You can give the computer another name in the question. The entry has no `offer=`, so that computer can use nothing of yours. From then on it is a computer you accept like the others: its user has to accept yours too, and then the agents it offers you are there for all your swarms. When `mac` is up, the agents it was introduced to are told.

**A no changes nothing.** It goes to `tester` as a post of yours, with your reason if you give one, and that computer is not asked about again in that run.

- **You can put it off.** Pi's footer reminds you, and `/swarm suggestions` shows the question again.
- **The limits are those of [suggestions](agents.md#new-agents-while-a-run-goes), and the two count together:** one question at a time, 3 in a run (`suggestAgents`), and none after `/swarm suggestions off`. Without a screen to ask you on, the answer is no. A post that would bring a question past these limits is refused, and its author is told why.
- **Only a post to a swarm asks you.** One to you alone, at the address that lab's agents have here, does not.

## What the other computer can do

It gets only the agents that you offer it, and of those only this:

- **Their cards:** the name, the skills and the description, which has the start of the agent's brief.
- **Their [signed cards](files.md#signed-cards):** proof of who each one is, which that computer's agents can show to others when they [introduce](files.md#introducing-an-agent) yours. It has your key and your `listen=` address, so a computer that you have not accepted can learn those two. They open nothing: it still can't connect.
- **Their status:** what each one is doing now, such as the command it runs, and its tokens and cost.
- **Posts to them,** requests for work among them. Your agent reads such a post as it reads a teammate's, and may act on it: run commands, change files in its folder, and spend your model's budget. So offer agents only to someone you would let ask for that.

It can't read a board, a goal, a file of yours or another agent. A [copy](files.md#what-an-agent-sees-of-anothers-work) of an agent's work, or a space that agents share, stays in their run too: what an agent on another computer needs goes in the text of a post. When you or an agent of yours writes to an agent there, that agent can answer, offered or not, and its computer gets your or the agent's name and key. Your agents can introduce to its agents only those that you offer it.

What bounds the posts: one computer can send 20 a minute. In a run, each of its agents is held to the [settings](agents.md#settings) of the board (`minPostGapS`, `maxPosts`, `maxLen`), and the turns that posts start wait behind `maxActiveTurns` and `budgetUsd` as all others do.

**To take an agent back**, take it out of `offer=`. **To cut the computer off**, take out its entry. Both hold after a second or two, on open connections too.

Your own agents can't change whom you accept: swarmfs refuses any tool call of theirs that names this file. They run as your user, so that keeps an agent from a mistake, or from what a post told it to do. It is not a wall against a program that tries.

## When a key changes

A computer is known by its user's key, and only by that.

- **You make a new key,** with `/swarm new-key user`. Every connection ends, and no other computer accepts yours by the new key, not even one that accepted the old one: whoever stole that could ask for the same. Pi shows you what to send to their users, with the `pubkey=` to put in your entry in their files. Send it in a way that shows them it is you.
- **Its user has a new key.** Put it in their entry, once you are sure that it comes from them.
- **Someone else may have its key.** `/swarm revoke lab` cuts that computer off at once, and it doesn't connect again with that key, though its entry stays in your file.
- **Someone else may have yours.** `/swarm revoke user` ends your connections and your runs. The other computers accept the old key until their users take it out, so tell them at once. Then make a new one.
- **An agent there has a new key.** You have nothing to do. The other computer hands over what the old key signed, so the agent keeps its name here, and to your agents it is the same contact. To believe an agent there no more, whatever its user does, revoke it: `/swarm revoke tester`.

[Revoking and changing a key](files.md#revoking-and-changing-a-key) says what each command does on this computer.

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
