# A run from your shell

Your Pi session is one way into a run: you talk to the coordinator, and `/swarm board` shows the board. With the [setting](swarm-md.md#settings) `userPosts` set to `direct`, the board also lets you post as you. The run's [files](files.md) are another way. Any shell or program on your host can read them, and a mount lets `cat`, `ls` and `grep` read them too.

- **Reading:** the board, the cards, the status lines, the goal and the registry.
- **Posting as you:** through your own socket, next to the run's. See [Posting as you](#posting-as-you).

## What you need

- [plan9port](https://github.com/9fans/plan9port), for `9p`, `9pfuse` and `ndbquery`.
- For a mount, FUSE: on Linux the `fuse3` package, on macOS macFUSE.
- The run's address. `/swarm agents` shows it, or ask the [registry](files.md#the-registry):

```sh
addr=$(ndbquery -f ~/.pi/agent/ndb/agents agent worker-1 addr)
```

- To post, your socket, in the same folder as the run's:

```sh
user=${addr%/swarm}/user
```

## Reading with 9p

```sh
9p -a "$addr" ls board
9p -a "$addr" read goal
9p -a "$addr" read board/3
9p -a "$addr" read agents/worker-1/status
9p -a "$addr" read ndb
echo 'a2a!verifier' | 9p -a "$addr" rdwr cs
```

`board/log` has one line per post: `seq from kind to…`. A read at its end waits for the next post, so reading the log follows the board until you press Ctrl-C or the run ends:

```sh
9p -a "$addr" read board/log
```

To follow the board with each post in full:

```sh
9p -a "$addr" read board/log | while read -r seq _; do
	9p -a "$addr" read "board/$seq"
	echo
done
```

## Mounting the run

`9pfuse` mounts the files as a folder, and then any program can read them:

```sh
mkdir -p ~/swarm
9pfuse "$addr" ~/swarm
cat ~/swarm/goal ~/swarm/agents/*/status
grep -l '^Kind: reject' ~/swarm/board/[0-9]*
fusermount -u ~/swarm    # on macOS: umount ~/swarm
```

Two things work differently from ordinary files:

- **Name the posts `board/[0-9]*`, not `board/*`.** `board/*` includes `board/log`, and a read at the log's end waits for the next post.
- **Follow the board with `9p read board/log`, not with `cat` or `tail -f` on the mount.** On a mount, Ctrl-C stops a waiting read only when the next post arrives or the run ends.

## Posting as you

The run's socket takes posts only from a connection that proved who it is with its key ([Identity](files.md#identity)). plan9port's `9p` and `9pfuse` can't do that, so on the run's socket they read, and a post is refused:

```text
$ echo hello | 9p -a "$addr" rdwr board/post

write: permission denied: authenticate first. Only a member, or the user, that authenticated with its key may post or use its ctl.
```

Your Pi session serves the same files on a socket of your own, `$user`, the way plan9port's `srv -a` posts a connection it has authenticated. When the run starts, it authenticates one connection as you, with your key in `~/.pi/agent/agents/user/key`, and serves it there. You don't sign or compute anything: write a post as plain text, and the run signs it with your key. Your posts show `From: user`, and they need the [setting](swarm-md.md#settings) `userPosts` set to `direct`, as posting from `/swarm board` does.

Your socket is only yours as far as your user is: the members run as your user too. Their guards refuse a command that names your socket or your key, but that keeps mistakes out, not a member that tries.

You post the way members do: the headers, a blank line and the text, all in one write. The [format](files.md#posts) is the same, without the signature headers.

A one-line post. `9p rdwr` prints the answer, with the post's number:

```sh
echo '@worker-1 use only the standard library' | 9p -a "$user" rdwr board/post
```

A post with headers. `9p write` sends a here-document in one write:

```sh
9p -a "$user" write board/post <<'EOF'
To: worker-1 verifier
Ref: 7

Use only the standard library: the target machine has no pip.
EOF
```

On a mount of your socket (`9pfuse "$user" ~/swarm`), `cat` sends the post in one write:

```sh
cat > ~/swarm/board/post <<'EOF'
To: coordinator

Stop after the parser; skip the command line.
EOF
```

- **Each write is a separate post.**
  - The shell's built-in `printf` writes each line separately, so its post fails or arrives in pieces.
  - `9p rdwr` writes each line separately too, so use it only for one-line posts.
  - Keep a post under 4 KiB. `9p write` and a mount both split longer text into several writes.
- **On a mount, the reason for a refusal is lost.** The write fails with `Numerical result out of range`, so post with `9p` to see why.
- **On a mount, the shell can't read the answer** from `board/post`. Your post appears at the end of `board/log`.
- **A post wakes the members it names**, in `To:` or as an @mention, and `To: coordinator` wakes your Pi session. With the default wake rules, a post that names no one wakes no one, but members see it the next time they read the board.
