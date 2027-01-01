// The bash guardrail, on commands Qwen3.5-9B members ran in two real runs of the README's
// word-count example (paths adapted), and on what each rule must still allow.
import { execFileSync } from "node:child_process";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { bashRefusal, changesRefusal, type GuardContext, othersRefusal, parseBash } from "../src/guard.ts";
import { othersFiles, usersFiles } from "../src/home.ts";
import { closedWork, copyPath, emptyNs, nsFile, nsText } from "../src/ns.ts";
import { asTheUserRuns, landsAt } from "../src/paths.ts";
import { buildPlan } from "../src/plan.ts";
import { teamPrompt } from "../src/teamwork.ts";
import { factsOf } from "./helpers/facts.ts";

const root = mkdtempSync(join(tmpdir(), "swarm-guard-"));
const run = "wordcount-tool-20261213-193309-1b13";
const runDir = join(root, ".pi", "swarms", run);
const ws = join(runDir, "worktrees", "worker-2");
const scratch = join(runDir, "scratch", "worker-2");
const verifierWs = join(runDir, "worktrees", "verifier");
for (const d of [ws, scratch, verifierWs, join(runDir, "worktrees", "worker-1")]) mkdirSync(d, { recursive: true });
symlinkSync(root, join(ws, "up"));

const team = `swarm/${run}/main`;
const branches = new Set(["main", team, `swarm/${run}/worker-1`, `swarm/${run}/worker-2`]);
const worker: GuardContext = {
	cwd: ws,
	scratch,
	refs: `swarm/${run}/`,
	own: `swarm/${run}/worker-2`,
	team,
	env: { HOME: join(root, "home"), TMPDIR: scratch, SWARMFS_SCRATCH: scratch },
	isBranch: (b) => branches.has(b),
};
const verifier: GuardContext = { ...worker, cwd: verifierWs, own: undefined };
const refused = (cmd: string, ctx = worker) => bashRefusal(cmd, ctx);

/** What a member of a run without git is told about how the team works. */
const noGitPrompt = (id: string) =>
	teamPrompt(
		factsOf(
			buildPlan(
				{
					id: "count",
					goal: "Count words",
					members: [
						{ id: "worker-1", role: "worker", brief: "Write it" },
						{ id: "verifier", role: "verifier", brief: "Check it" },
					],
				},
				{ provider: "p", model: "m", route: "p", contextWindow: 0, maxOutputTokens: 0, price: { input: 0, output: 0 } },
				{ git: false },
			),
			{ noGit: true },
		),
		id,
		"/its/own/folder",
	);

describe("parseBash", () => {
	it("splits commands, removes quotes and finds what redirections write", () => {
		const cmds = parseBash(`cd "a b" && echo 'x > y' > out.txt 2>&1; cat <<'EOF' > f\ncd /\nEOF\ngit status`);
		expect(cmds.map((c) => c.words.map((w) => w.text))).toEqual([
			["cd", "a b"],
			["echo", "x > y"],
			["cat"],
			["git", "status"],
		]);
		expect(cmds[1]!.writes.map((w) => w.text)).toEqual(["out.txt"]);
		expect(cmds[2]!.writes.map((w) => w.text)).toEqual(["f"]);
	});

	it("reads inside command substitutions and expands known variables", () => {
		const cmds = parseBash('echo "$(cd /x && pwd)" > "$TMPDIR/a"', { TMPDIR: "/s" });
		expect(cmds.map((c) => c.words[0]?.text)).toEqual(["cd", "pwd", "echo"]);
		expect(cmds.at(-1)!.writes[0]).toEqual({ text: "/s/a", dynamic: false });
	});

	it("finds what redirections read, and keeps the text of here-documents", () => {
		const cmds = parseBash(
			"python3 - a <<'EOF' > out\nopen('b')\nEOF\nwhile read -r l; do :; done < in; n=$(<count); f <<-X <<Y\n\tone\n\tX\ntwo\nY\nend <<< here 2>&1",
		);
		expect(cmds.map((c) => c.reads.map((w) => w.text)).filter((r) => r.length)).toEqual([["in"], ["count"]]);
		expect(cmds.map((c) => [c.words[0]?.text, c.texts]).filter(([, texts]) => texts!.length)).toEqual([
			["python3", ["open('b')\nEOF\n"]],
			["f", ["\tone\n\tX\n", "two\nY\n"]],
		]);
		expect(cmds.at(-1)!.words.map((w) => w.text)).toEqual(["end"]);
		// What runs in <( ) is a command, not a file.
		expect(
			parseBash("diff <(sort a) <(sort b) c < d").map((c) => [c.words.map((w) => w.text), c.reads.map((w) => w.text)]),
		).toEqual([
			[["diff"], []],
			[["sort", "a"], []],
			[["sort", "b"], []],
			[["c"], ["d"]],
		]);
	});

	it("says what is known of a word before the first part that only bash can tell", () => {
		const [cmd] = parseBash('cat ../w/$f "$D/x" a/`ls`/$f "b/$(ls)" $HOME/c $HOME/$f plain', { HOME: "/h" }).slice(-1);
		expect(cmd!.words.map((w) => w.known)).toEqual([undefined, "../w/", "", "a/", "b/", undefined, "/h/", undefined]);
		expect(cmd!.words.map((w) => w.dynamic)).toEqual([false, true, true, true, true, false, true, false]);
	});
});

describe("bashRefusal: what the recorded runs did", () => {
	it("refuses leaving the workspace for the user's checkout", () => {
		expect(refused(`cd ${root} && git checkout -b temp-main ce1af49`)).toMatch(/Refused: cd .* leaves your workspace/);
		expect(refused(`cd ${root} && git switch --detach && git log --oneline -5`)).toMatch(/leaves your workspace/);
		expect(refused(`cd ${root} && python3 -m unittest -v test_wordcount`)).toMatch(
			/leaves your workspace.*\(cat <path>\), and to see another commit use git show <sha>:<file> or git checkout --detach <sha> in your own workspace\.$/,
		);
		expect(refused(`cd ${root} && rm -f test_wordcount.py wordcount.py && git status`)).toMatch(/leaves/);
		// Another member's worktree is not this member's either.
		expect(refused(`cd ${join(runDir, "worktrees", "worker-1")} && git checkout --detach`)).toMatch(/leaves/);
		// A symbolic link inside the workspace does not make the user's checkout part of it.
		expect(refused("cd up && git status")).toMatch(/leaves/);
		expect(refused("cd")).toMatch(/leaves/);
	});

	it("refuses temporary files in /tmp and copies into the user's checkout", () => {
		expect(refused('echo -e "hello world\\nthis" > /tmp/test.txt && python3 wordcount.py /tmp/test.txt')).toMatch(
			/writing to \/tmp\/test.txt is outside .* put temporary files in \$TMPDIR/,
		);
		expect(refused(`bash -c 'echo "hello world" > /var/tmp/t1.txt'`)).toMatch(/\/var\/tmp\/t1.txt is outside/);
		expect(refused("mkdir -p /tmp/test_temp && mv test_wordcount.py /tmp/test_temp/")).toMatch(/mkdir \/tmp/);
		expect(refused(`cp ${join(runDir, "worktrees", "worker-1", "wordcount.py")} ${root}/test_wordcount.py`)).toMatch(
			/cp .*test_wordcount.py is outside/,
		);
		expect(refused(`git show 5c6cc80:test_wordcount.py > ${root}/test_wordcount.py`)).toMatch(/outside/);
	});

	it("says which file of the workspace to use in place of one in the user's checkout", () => {
		const ctx = { ...worker, project: root };
		expect(refused(`cat a.py > ${root}/src/reader.py`, ctx)).toBe(
			`Refused: writing to ${root}/src/reader.py is outside your workspace (${ws}) or your scratch folder ($TMPDIR, ${scratch}). It is in the user's own copy of the project, not in yours: use ${ws}/src/reader.py instead.`,
		);
		// What is not the project's has no place there: a file elsewhere, or in a teammate's workspace.
		for (const path of ["/tmp/x", join(verifierWs, "a.py"), join(runDir, "plan.json")])
			expect(refused(`echo hi > ${path}`, ctx)).toMatch(/Write files only there: put temporary files in \$TMPDIR/);
	});

	it("refuses checking out a branch that is not the member's own, the team branch above all", () => {
		expect(refused(`git checkout ${team}`, verifier)).toMatch(
			/put your detached checkout on a branch.*run git checkout --detach swarm\/.*\/main .*Never check out swarm\/.*\/main/,
		);
		expect(refused("git checkout main")).toMatch(/Stay on your branch swarm\/.*\/worker-2/);
		expect(refused(`git switch ${team}`)).toMatch(/Refused/);
		expect(refused("git checkout -b temp-main ce1af49")).toMatch(/temp-main is not one of this run's branches/);
	});

	it("refuses changing git's settings and pushing to a branch outside the run", () => {
		expect(refused(`git config receive.denyCurrentBranch ignore && git push . HEAD:${team}`)).toMatch(/git config/);
		expect(refused("git config --unset receive.denyCurrentBranch")).toMatch(/git config/);
		expect(refused("git push . HEAD:main")).toMatch(/would update main/);
		expect(refused("git push origin HEAD:refs/heads/main")).toMatch(/would update refs\/heads\/main/);
		expect(refused("git fetch . HEAD:main")).toMatch(/would update main/);
		expect(refused("git branch -f main HEAD")).toMatch(/change main, which is not one of this run's branches/);
		expect(refused("git branch -D temp-main")).toMatch(/temp-main/);
		expect(refused("git update-ref refs/heads/main HEAD")).toMatch(/change main, which is not one of this run/);
		expect(refused("git stash")).toMatch(/stash is shared/);
		expect(refused("git worktree remove ../worker-1")).toMatch(/git worktree remove/);
	});

	it("refuses overriding where git works", () => {
		expect(refused(`GIT_DIR=${root}/.git git checkout main`)).toMatch(/pinned/);
		expect(refused(`git --git-dir=${root}/.git status`)).toMatch(/pinned/);
		expect(refused(`git --work-tree ${root} status`)).toMatch(/pinned/);
		expect(refused("unset GIT_DIR GIT_WORK_TREE; git status")).toMatch(/pinned/);
		expect(refused(`env -u GIT_DIR git -C ${root} status`)).toMatch(/pinned/);
		expect(refused(`git -C ${root} switch --detach`)).toMatch(/git -C .* is outside/);
	});
});

describe("bashRefusal: what members still do", () => {
	it("allows the landing flow, tests and reads in the workspace", () => {
		for (const cmd of [
			"git log --oneline -5 && git status && ls -la",
			"git add wordcount.py && git commit -m 'wordcount.py: count(text) and CLI'",
			`git rebase ${team} && git push . HEAD:${team}`,
			`git push -q . HEAD:refs/heads/${team}`,
			"python3 -m unittest -v test_wordcount.py 2>&1 | head -20",
			"echo x > out.txt && cat out.txt > /dev/null 2>&1",
			`echo x > "$TMPDIR/t.txt" && python3 wordcount.py $TMPDIR/t.txt`,
			`printf 'a\\n' > ${scratch}/t.txt && mkdir -p sub/dir && touch sub/dir/a`,
			"cd sub && cd .. && rm -f sub/dir/a",
			`cd ${scratch} && echo hi > x`,
			`cat ${join(root, "wordcount.py")} && ls -la ${root}`,
			"git show HEAD~1:wordcount.py | head",
			"git branch -a && git branch --show-current && git branch --contains HEAD",
			`git branch ${`swarm/${run}/worker-2-fix`} && git branch -D ${`swarm/${run}/worker-2-fix`}`,
			"git checkout -- wordcount.py && git checkout HEAD~1 -- test_wordcount.py",
			`git checkout ${team} -- wordcount.py`,
			`git checkout swarm/${run}/worker-2`,
			"git config --get user.name && git config user.email && git config -l",
			"git stash list",
			"git worktree list",
			"git reset --hard HEAD~1",
			`git -C ${ws} status`,
			"cat <<'EOF' > notes.md\ncd /\ngit checkout main\nEOF",
			"python3 -c 'import sys; print(sys.argv)' '> /tmp/x'",
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
	});

	it("lets the verifier check out any commit detached", () => {
		expect(refused("git checkout --detach da32a02", verifier)).toBeUndefined();
		expect(refused(`git switch --detach ${team}`, verifier)).toBeUndefined();
		// A SHA is not a branch: git checks it out detached.
		expect(refused("git checkout da32a02", verifier)).toBeUndefined();
	});

	it("gives a member without a worktree (subfolder or shared) no git rules, only the folder ones", () => {
		const folder: GuardContext = { cwd: ws, scratch, env: worker.env, isBranch: worker.isBranch };
		expect(refused("git checkout main && git config a.b c", folder)).toBeUndefined();
		expect(refused(`cd ${root}`, folder)).toMatch(/leaves/);
		expect(refused("echo x > /tmp/x", folder)).toMatch(/outside/);
	});
});

describe("bashRefusal: branches only their owner may move", () => {
	const teammate = `swarm/${run}/worker-1`;
	const own = `swarm/${run}/worker-2`;
	// The controller passes every member's own branch; a branch a member made itself is not one.
	const listed: GuardContext = {
		...worker,
		branches: [teammate, own],
		isBranch: (b) => branches.has(b) || b === `${own}-fix`,
	};
	const listedVerifier: GuardContext = { ...listed, cwd: verifierWs, own: undefined };

	it("refuses the verifier every form that puts its checkout on a branch, or creates or resets one", () => {
		for (const cmd of [
			`git checkout -b ${team}`,
			`git checkout -B ${team} HEAD`,
			`git switch -c ${team}`,
			`git switch -C ${team}`,
			`git checkout -B ${teammate}`,
			`git switch -C ${teammate} ${team}`,
			`git checkout -b swarm/${run}/verify`,
			`git checkout ${teammate}`,
			"git checkout -",
			"git checkout --track origin/main",
		]) {
			expect(refused(cmd, listedVerifier), cmd).toMatch(/Keep your checkout detached/);
		}
		for (const cmd of [
			`git branch -f ${team} HEAD~1`,
			`git branch -f ${teammate} HEAD`,
			`git branch -D ${team}`,
			`git branch -m ${team} x`,
			`git update-ref refs/heads/${team} HEAD`,
			`git update-ref refs/heads/${teammate} HEAD`,
		]) {
			expect(refused(cmd, listedVerifier), cmd).toMatch(/Refused: git (branch|update-ref) would change swarm\//);
		}
		expect(refused(`git push . HEAD:${team}`, listedVerifier)).toMatch(/you do not land them/);
	});

	it("refuses a worker attaching to, resetting or deleting the team branch or a teammate's", () => {
		for (const [cmd, why] of [
			[`git checkout -B ${team}`, /move your checkout off your branch .*Never check out swarm\/.*\/main/],
			[`git checkout -b ${teammate}`, /move your checkout off your branch/],
			[`git switch -C ${teammate} HEAD`, /move your checkout off your branch/],
			[`git rebase ${team} ${teammate}`, /move your checkout off your branch/],
			[`git branch -f ${team} HEAD`, /change swarm\/.*\/main, which is the team branch/],
			[`git branch -f ${teammate} HEAD`, /a teammate's branch/],
			[`git branch -D ${teammate}`, /a teammate's branch/],
			[`git branch -m ${own}-old`, /Stay on your branch/],
			[`git update-ref refs/heads/${team} HEAD~1`, /the team branch/],
			[`git push . +HEAD:${team}`, /force, delete or rewrite/],
			[`git push -f . HEAD:${team}`, /force, delete or rewrite/],
			[`git push --force-with-lease . HEAD:${team}`, /force, delete or rewrite/],
			[`git push . :${team}`, /force, delete or rewrite/],
			[`git push --delete . ${team}`, /force, delete or rewrite/],
			[`git push . HEAD:${teammate}`, /a teammate's branch/],
		] as const) {
			expect(refused(cmd, listed), cmd).toMatch(why);
		}
	});

	it("still lets a worker land, rebase, reset its own branch and use branches it made", () => {
		for (const cmd of [
			`git rebase ${team} && git push . HEAD:${team}`,
			`git push . HEAD:${own}`,
			`git checkout -B ${own} ${team}`,
			`git branch -f ${own}-fix HEAD && git branch -D ${own}-fix`,
			`git branch ${own}-try ${team}`,
			`git push . HEAD:refs/heads/${own}-fix`,
			"git reset --hard HEAD~1",
		]) {
			expect(refused(cmd, listed), cmd).toBeUndefined();
		}
		expect(refused(`git checkout --detach ${team} && git reset --hard ${team}`, listedVerifier)).toBeUndefined();
	});
});

describe("bashRefusal: the shared config", () => {
	it("refuses what the verifier ran in a real run, and every other remote or upstream change", () => {
		// Recorded (Qwen3.5-9B, 4c2df31): it wrote a [remote "main"] section into the user's .git/config.
		expect(
			refused(
				`git remote add main ../worktrees/worker-2/swarm/${run}/main.git 2>/dev/null; git push main HEAD; git rebase ${team} && git push`,
				verifier,
			),
		).toMatch(/git remote add writes the repository's config, which the user's checkout shares/);
		expect(refused("git checkout -b verify-branch && git push -u origin verify-branch", verifier)).toMatch(
			/Keep your checkout detached.*git checkout --detach swarm\/.*\/main/,
		);
		for (const cmd of [
			"git remote set-url origin ../x.git",
			"git remote rename origin upstream",
			"git remote remove origin",
			"git remote rm origin",
			"git remote prune origin",
			"git branch --set-upstream-to=origin/main",
			`git branch --set-upstream-to origin/main swarm/${run}/worker-2`,
			"git branch -u origin/main",
			"git branch --unset-upstream",
			`git push -u . HEAD:swarm/${run}/worker-2`,
			`git push --set-upstream origin swarm/${run}/worker-2`,
			"git pull --set-upstream origin main",
			"git submodule init",
			"git submodule update --init --recursive",
			"git submodule sync",
			"git sparse-checkout set src",
			"git config --local core.hooksPath x",
			"git config set user.name x",
		]) {
			expect(refused(cmd), cmd).toMatch(/writes the repository's config/);
		}
	});

	it("allows reading remotes, upstreams and submodules", () => {
		for (const cmd of [
			"git remote -v",
			"git remote",
			"git remote show origin",
			"git remote get-url origin",
			"git branch -vv",
			"git submodule status",
			"git submodule update",
			"git config --get remote.origin.url",
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
	});
});

describe("bashRefusal: folders as bash sees them", () => {
	it("resolves $PWD where each command runs, and keeps a subshell's cd to itself", () => {
		for (const cmd of [
			'cd src && touch "$PWD/../fixture"',
			`cd src && touch $PWD/../fixture && cat \${PWD}/../fixture`,
			"cd src && (cd .. && npm test); mkdir ../dist",
			"cd src && bash -c 'cd .. && ls'; mkdir ../dist",
			"(cd src && make) && touch src/out",
			"cd src && echo $(cd .. && pwd) > ../where.txt",
			"if cd src; then touch ../ok; fi",
			"{ cd src; touch ../ok; }",
			// `&` ends a background command; the next one runs in this shell, so its cd counts.
			"npm run build & cd src; touch ../build.log",
			"npm test | tee test.log & cd src; touch ../ok",
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
	});

	it("still refuses writes that land outside after those rules", () => {
		expect(refused('cd src && touch "$PWD/../../x"')).toMatch(/touch \$PWD\/\.\.\/\.\.\/x is outside/);
		expect(refused("(cd src); mkdir ../dist")).toMatch(/mkdir \.\.\/dist is outside/);
		expect(refused("cd src | cat; mkdir ../dist")).toMatch(/mkdir \.\.\/dist is outside/);
		// A background cd runs in a subshell of its own.
		expect(refused("cd src & mkdir ../dist")).toMatch(/mkdir \.\.\/dist is outside/);
		// sed edits in place the files after its script, and its script is no file.
		for (const sed of ["sed -i 's|/etc|x|' ../a.py", "sed -i '' -f fix.sed ../a.py", "sed -ni.bak -e 1p a.py ../a.py"])
			expect(refused(sed), sed).toMatch(/sed -i \.\.\/a\.py is outside/);
		for (const sed of ["sed -i '/etc/d' a.py", "sed -i -e 's|/etc|x|' a.py", "sed -n 's|/etc|x|p' /etc/hosts"])
			expect(refused(sed), sed).toBeUndefined();
	});
});

describe("bashRefusal: the verifier's way to the team's latest commit", () => {
	it("names git checkout --detach <team branch> when it looks for the team branch as a folder", () => {
		// Recorded (Qwen3.5-9B, 4c2df31): the verifier tried the branch name as a folder under the run's.
		expect(refused(`cd ${join(runDir, "main")} && git log --oneline -5`, verifier)).toMatch(
			new RegExp(
				`leaves your workspace.*run git checkout --detach ${team} in your workspace: ${team} is a branch, not a folder`,
			),
		);
		expect(refused(`cd ${root}`)).not.toMatch(/is a branch, not a folder/);
	});
});

describe("bashRefusal: repositories nested in the workspace", () => {
	it("leaves git in a submodule or a test's own repository to that repository", () => {
		mkdirSync(join(ws, "vendor", "lib"), { recursive: true });
		writeFileSync(join(ws, "vendor", "lib", ".git"), "gitdir: ../../.git/modules/lib\n");
		mkdirSync(join(scratch, "fixture", ".git"), { recursive: true });
		for (const cmd of [
			"cd vendor/lib && git checkout main && git branch -f main HEAD",
			"git -C vendor/lib checkout -b topic",
			"cd vendor/lib && git remote -v && git config core.x y",
			`cd ${scratch}/fixture && git checkout -b feature && git config user.name t`,
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
		// The workspace itself keeps every rule.
		expect(refused("cd vendor && git checkout main")).toMatch(/Stay on your branch/);
		expect(refused("git -C vendor checkout main")).toMatch(/Stay on your branch/);
	});
});

describe("bashRefusal: a teammate's work that is not open to the agent", () => {
	const closed = "is @worker-1's work, which no one else sees until @worker-1 opens it to them";
	const theirs = join(runDir, "worktrees", "worker-1");
	const file = nsFile(runDir, "worker-2");
	const asked: string[][] = [];
	const ctx: GuardContext = {
		...worker,
		others: closedWork(file, team),
		// What it is asked of each git command: its subcommand and what follows.
		commits: (words) => {
			asked.push([...words]);
			return words.includes("closed") ? "closed is @worker-1's work alone" : undefined;
		},
	};

	it("is refused to every command that names it", () => {
		for (const command of [
			`cat ${theirs}/wordcount.py`,
			"cat ../worker-1/wordcount.py",
			"cp -r ../worker-1/. .",
			"diff wordcount.py ../worker-1/wordcount.py",
			"grep -rn def ../worker-1",
			`bash -c "cat ../worker-1/wordcount.py"`,
			"cd src && cat ../../worker-1/wordcount.py",
			"python3 ../worker-1/wordcount.py < in.txt",
		])
			expect(refused(command, ctx), command).toContain(closed);
		expect(refused("ls ..", ctx)).toContain("has the work of every agent of the run in it");
		// Its own files and the project's are not, whatever its own path has in it.
		for (const command of [`cat ${ws}/a.py`, "ls -la . src", `cat ${root}/README.md`, `ls ${root}`])
			expect(refused(command, ctx), command).toBeUndefined();
	});

	it("is refused in every way that the words of a command can name it", () => {
		for (const command of [
			// What a small model ran in a real run, once a read of the file had been refused.
			`PYTHONPATH=${theirs} python3 report.py`,
			`PYTHONPATH="${theirs}:${ws}" python3 report.py`,
			"PYTHONPATH=.:../worker-1 python3 report.py",
			"PYTHONPATH=../worker-1:$PYTHONPATH python3 report.py",
			"env PYTHONPATH=../worker-1 python3 report.py",
			"export PYTHONPATH=../worker-1 && python3 report.py",
			`W=${theirs}; cat "$W/wordcount.py"`,
			"pytest --rootdir=../worker-1",
			"gcc -I../worker-1/include a.c",
			"cat < ../worker-1/wordcount.py",
			"while read -r l; do echo $l; done < ../worker-1/a.txt",
			`echo "$(<../worker-1/wordcount.py)"`,
			"for f in *.py; do diff $f ../worker-1/$f; done",
			"cat ../worker-1/*.py",
			`python3 -c "import sys; sys.path.insert(0, '${theirs}'); import wordcount"`,
			"node -e 'require(\"../worker-1/a.js\")'",
			"PYTHONPATH=. python3 - <<'EOF'\nprint(open('../worker-1/wordcount.py').read())\nEOF",
		]) {
			expect(refused(command, ctx), command).toContain(closed);
			expect(othersRefusal(command, ws, ctx.others!, worker.env), command).toContain(closed);
		}
		// Of a path that goes on with a variable or a wildcard, what is known is a folder with everyone's work in it.
		for (const command of [
			"for w in worker-1; do cat ../$w/wordcount.py; done",
			"cat ../$(echo worker-1)/wordcount.py",
			"cat ../`echo worker-1`/src/wordcount.py",
			"cat ../wor$n/wordcount.py",
			"cat ../wor*/wordcount.py",
			"cat ../*/wordcount.py",
			"cat ../{worker-1,verifier}/wordcount.py",
			`cat ${runDir}/*/worker-1/wordcount.py`,
			`cat ${dirname(runDir)}/*/worktrees/worker-1/wordcount.py`,
			`python3 -c "print(open(f'${dirname(theirs)}/{w}/a.py').read())"`,
		])
			expect(refused(command, ctx), command).toContain("has the work of every agent of the run in it");
	});

	it("is found in a path with a colon in it, which is no list", () => {
		const project = join(root, "a:b");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "x"), "");
		const others = (abs: string) => (abs.startsWith(project) ? `${abs} is closed` : undefined);
		expect(othersRefusal(`cat ${project}/x`, ws, others, worker.env)).toBe(`Refused: ${project}/x is closed`);
		expect(othersRefusal(`X=${ws}:${root}/b python3 x.py`, ws, others, worker.env)).toBeUndefined();
	});

	it("is not looked for in a folder that it refuses, which this very process may serve", () => {
		// The folder that a run is mounted on (mount.ts): to ask it anything, the session's process would wait for itself.
		const served = join(root, "served");
		const others = (abs: string) => (abs.startsWith(served) ? "served by this process" : undefined);
		const read = vi.spyOn(fs, "readdirSync");
		syncBuiltinESMExports();
		try {
			expect(othersRefusal("cat x:y/z", ws, others, worker.env)).toBeUndefined();
			expect(read.mock.calls.map(([dir]) => dir)).toEqual(["."]);
			for (const command of [`cat ${served}/a:b`, `PATH=${served}/bin:/usr/bin ls`, `cat < ${served}/a:b/c`])
				expect(othersRefusal(command, ws, others, worker.env), command).toBe("Refused: served by this process");
			expect(read.mock.calls.filter(([dir]) => String(dir).startsWith(served))).toEqual([]);
		} finally {
			read.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("is not what a command names in those ways of its own, or what it only says", () => {
		for (const command of [
			`PYTHONPATH=${ws}:$PYTHONPATH python3 report.py`,
			`PYTHONPATH=${ws}:/usr/lib/python3:../../../../../src python3 report.py`,
			`docker run -v ${ws}:/work -v ${scratch}:/tmp python python3 report.py`,
			"git show HEAD:src/a.py",
			"OUT=$TMPDIR/x; echo a > $OUT; wc -l < $OUT",
			"for f in *.py src/*; do wc -l $f ./src/$f; done",
			`python3 -c "print('/'.join('ab'), '{}:{}'.format(1, 2), open('./a.py').read())"`,
			`cat "$UNKNOWN/wordcount.py" $(git ls-files) \`ls\``,
			// A file that it writes and a message are text, whatever they speak of.
			"cat > notes.md <<'EOF'\nThe tests need '../worker-1/wordcount.py'.\nEOF",
			`git commit -m "Test what '../worker-1/wordcount.py' had"`,
		]) {
			expect(refused(command, ctx), command).toBeUndefined();
			expect(othersRefusal(command, ws, ctx.others!, worker.env), command).toBeUndefined();
		}
	});

	it("is refused to the git commands that show it, wherever they stand in a command", () => {
		for (const command of [
			"git show closed",
			"git --no-pager log -p closed",
			"git -C . show closed",
			"cd src && git diff closed",
			"git status && (git show closed | head)",
			`echo "$(git show closed)"`,
			"diff <(git show closed) wordcount.py",
			`bash -c "git show closed"`,
			"GIT_PAGER=cat git show closed",
		]) {
			expect(refused(command, ctx), command).toBe("Refused: closed is @worker-1's work alone");
			// The session's agent has the same rule, and few others.
			expect(
				othersRefusal(command, ws, () => undefined, worker.env, ctx.commits),
				command,
			).toBe("Refused: closed is @worker-1's work alone");
		}
		asked.length = 0;
		expect(refused("git -c color.ui=never log --oneline -3", ctx)).toBeUndefined();
		expect(asked).toContainEqual(["log", "--oneline", "-3"]);
		// Of a word with a variable in it, what comes before that.
		for (const check of [refused, (c: string) => othersRefusal(c, ws, () => undefined, worker.env, ctx.commits)]) {
			asked.length = 0;
			expect(check(`for w in worker-1; do git show swarm/${run}/$w:a.py $w; done`, ctx)).toBeUndefined();
			expect(asked).toEqual([["show", `swarm/${run}/*`]]);
		}
		// Without a run there is nothing of a teammate's.
		expect(othersRefusal("git show closed", ws, () => undefined, worker.env)).toBeUndefined();
	});

	it("is written in only in a space that they share", () => {
		const space = join(runDir, "shared", "parser");
		mkdirSync(space, { recursive: true });
		expect(refused(`echo x > ${space}/a.py`, ctx)).toContain("is a space that other agents share");
		mkdirSync(join(runDir, "ns"), { recursive: true });
		writeFileSync(nsFile(runDir, "worker-1"), nsText(emptyNs("worker-1")));
		writeFileSync(file, nsText({ ...emptyNs("worker-2"), spaces: [{ name: "parser", with: ["worker-1"], post: 4 }] }));
		const sharing: GuardContext = { ...ctx, spaces: [space] };
		for (const command of [
			`echo x > ${space}/a.py`,
			`mkdir -p ${space}/src && cp a.py ${space}/src/`,
			`cd ${space} && ls`,
		])
			expect(refused(command, sharing), command).toBeUndefined();
		expect(refused(`echo x > ${root}/a.py`, sharing)).toContain(` or a space you share (${space})`);
		expect(refused(`cp a.py ${theirs}/`, sharing)).toContain(closed);
	});
});

describe("changesRefusal: what the session's agent leaves to others while a run goes", () => {
	const project = join(root, "project");
	const theirs = (abs: string) =>
		abs.startsWith(`${project}/`) && !abs.includes("/.pi/") ? `not ${abs.slice(project.length + 1)}` : undefined;
	const env = { HOME: join(root, "home"), TMPDIR: scratch };
	const why = (command: string, cwd = project) => changesRefusal(command, cwd, theirs, (sub) => `no ${sub}`, env);

	it("is every git command that changes the checkout, wherever the words say that it runs", () => {
		for (const [command, sub] of [
			// What a coordinator ran in a real run: it put a merge commit on the user's branch.
			["git merge --no-ff swarm/run/worker-1 2>&1", "merge"],
			["git log --oneline -3 && git checkout swarm/run/main", "checkout"],
			["cd src && git pull", "pull"],
			[`cd /tmp && git -C ${project}/src cherry-pick abc1234`, "cherry-pick"],
			["git -c user.name=x commit -qam done", "commit"],
			["bash -c 'git reset --hard HEAD~1'", "reset"],
			["env GIT_EDITOR=true timeout 60 git rebase main", "rebase"],
			["echo $(git stash pop)", "stash"],
			// Words that only look elsewhere.
			["git stash push -m list", "stash"],
			["git merge --stat topic", "merge"],
		] as const)
			expect(why(command), command).toBe(`no ${sub}`);
	});

	it("is every file of the project that a command writes by its own words", () => {
		for (const [command, file] of [
			["echo 5 > answer.txt", "answer.txt"],
			["cat > src/a.py <<'EOF'\nx = 1\nEOF", "src/a.py"],
			["python3 a.py | tee -a out/log.txt", "out/log.txt"],
			["sed -i 's/a/b/' README.md", "README.md"],
			["sed -n -i.bak -e 's/a/b/' README.md", "README.md"],
			["sed --in-place --expression='s/a/b/' README.md", "README.md"],
			["cp /tmp/a.py src/a.py", "src/a.py"],
			["mv a.py /tmp", "a.py"],
			["cd src && rm -rf build", "src/build"],
			[`cd /tmp && touch ${project}/a.py`, "a.py"],
		] as const)
			expect(why(command), command).toBe(`not ${file}`);
	});

	it("is nothing that only looks, nor what it does in a folder of its own", () => {
		for (const command of [
			"git log --oneline -3; git status --short; git branch -a; git diff --stat main..topic",
			"git show HEAD:a.py | sed -n '1,5p'",
			"git stash list && git stash show -p && git apply --check fix.patch && git commit --dry-run",
			// As a coordinator did, to land an answer itself: the checkout is its own.
			"git worktree add --detach /tmp/look topic && cd /tmp/look && echo 5 > answer.txt && git add answer.txt && git commit -qm x",
			"python3 a.py > /dev/null 2>&1; python3 a.py > /tmp/out.txt",
			"cp -r a.py src /tmp/look && sed 's/a/b/' a.py",
			"echo 'git merge topic > a.py'; grep -rn 'git merge' docs",
			"echo later >> .pi/notes.md && mkdir -p .pi/tmp",
			// Where it writes cannot be told from its words.
			'echo x > "$OUT"',
		])
			expect(why(command), command).toBeUndefined();
	});
});

describe("bashRefusal: the no-git verifier's flow, as its prompt describes it", () => {
	it("copies the files that the workers sent it into its own folder at their paths, and runs them there", () => {
		const project = mkdtempSync(join(tmpdir(), "swarm-nogit-"));
		const itsRun = join(project, ".pi", "swarms", run);
		const folders = join(itsRun, "folders");
		const [h1, h2] = ["1".repeat(64), "2".repeat(64)];
		const w1 = join(itsRun, copyPath("worker-1", h1));
		const w2 = join(itsRun, copyPath("worker-2", h2));
		// A nested layout: code in src/, tests in test/, config at the top.
		for (const d of [
			join(folders, "verifier"),
			join(folders, "worker-1"),
			join(w1, "src", "wordcount"),
			join(w2, "test"),
		])
			mkdirSync(d, { recursive: true });
		mkdirSync(join(itsRun, "ns"));
		writeFileSync(
			nsFile(itsRun, "verifier"),
			nsText({
				...emptyNs("verifier"),
				copies: [
					{ by: "worker-1", what: `files ${h1}`, post: 4 },
					{ by: "worker-2", what: `files ${h2}`, post: 5 },
				],
			}),
		);
		const own = join(folders, "verifier");
		const folder: GuardContext = {
			cwd: own,
			scratch,
			env: worker.env,
			others: closedWork(nsFile(itsRun, "verifier")),
		};
		const role = noGitPrompt("verifier");
		expect(role).toContain(
			"takes the latest copy that each worker sent it into that folder, unchanged, so each file keeps its path (`cp -r <the copy>/. .` once for each worker)",
		);
		// The prompt's flow, with real folders: every step is allowed.
		for (const cmd of [
			`cp -r ${w1}/. .`,
			`cp -r ${w2}/. . && python3 -m unittest -v`,
			`mkdir -p test && cp ${join(w2, "test", "test_wordcount.py")} test/`,
			`cp -r ${join(w1, "src")} .`,
			`mkdir -p src && cp -r ${join(w1, "src", "wordcount")} src/`,
			`cp ${join(w1, "pyproject.toml")} ${join(w2, "pytest.ini")} .`,
			"python3 -m unittest discover -s test -t . -v",
			`printf 'a b\nc d\n' > "$TMPDIR/two-lines.txt" && python3 -m src.wordcount "$TMPDIR/two-lines.txt"`,
			"mkdir -p cases && printf 'a b\n' > cases/one.txt && python3 -m src.wordcount cases/one.txt",
		]) {
			expect(refused(cmd, folder), cmd).toBeUndefined();
		}
		// It neither works in a copy nor changes one.
		expect(refused(`cd ${w1} && python3 -m unittest -v`, folder)).toMatch(/leaves your workspace/);
		expect(refused(`cp test/test_wordcount.py ${join(w1, "test")}/`, folder)).toMatch(/is outside/);
		// The folder that a worker works in is that worker's: the refusal says where the copy is.
		expect(refused("cp -r ../worker-1/. .", folder)).toBe(
			`Refused: ${join(folders, "worker-1")} is where @worker-1 works. You see the copy that it sent you in #4: its files are in ${w1}. For its work as it is now, ask @worker-1 for another.`,
		);
	});

	it("the prompt's copy recipe keeps a nested folder at its path", () => {
		const project = mkdtempSync(join(tmpdir(), "swarm-nogit-copy-"));
		const theirs = join(project, "worker-1");
		const own = join(project, "verifier");
		mkdirSync(join(theirs, "src", "wordcount"), { recursive: true });
		mkdirSync(join(theirs, "test"), { recursive: true });
		mkdirSync(own);
		writeFileSync(join(theirs, "src", "wordcount", "__init__.py"), "x\n");
		writeFileSync(join(theirs, "test", "test_wordcount.py"), "t\n");
		const role = noGitPrompt("verifier");
		// The recipe in the prompt, with <the copy> filled in, run twice.
		const recipes = [...role.matchAll(/`(cp -r <the copy>[^`]*)`/g)].map((m) => m[1]!);
		expect(recipes).toEqual(["cp -r <the copy>/. ."]);
		const cmd = recipes[0]!.replace("<the copy>", theirs);
		for (const c of [cmd, cmd]) execFileSync("bash", ["-c", c], { cwd: own });
		expect(readFileSync(join(own, "src", "wordcount", "__init__.py"), "utf8")).toBe("x\n");
		expect(readFileSync(join(own, "test", "test_wordcount.py"), "utf8")).toBe("t\n");
		// Not flattened to the top of the verifier's folder, and copied twice without nesting.
		expect(existsSync(join(own, "wordcount"))).toBe(false);
		expect(existsSync(join(own, "src", "wordcount", "wordcount"))).toBe(false);
	});

	it("the prompt's recipe runs a program as the user will, and a refused cd to the project gives it too", () => {
		const project = realpathSync(mkdtempSync(join(tmpdir(), "swarm-nogit-try-")));
		const itsRun = join(project, ".pi", "swarms", "r1");
		const [own, tmp] = [join(itsRun, "folders", "worker-1"), join(itsRun, "scratch", "worker-1")];
		for (const d of [own, tmp, join(project, "docs")]) mkdirSync(d, { recursive: true });
		writeFileSync(join(project, "data.csv"), "12\n");
		writeFileSync(join(own, "right.sh"), "cat data.csv\n");
		writeFileSync(join(own, "climbs.sh"), `cat "$(dirname "$0")/../../../../../data.csv"\n`);
		const env = { ...process.env, TMPDIR: tmp };
		const folder: GuardContext = { cwd: own, scratch: tmp, env, project };
		const bash = (command: string) =>
			execFileSync("bash", ["-c", command], { cwd: own, env, encoding: "utf8", stdio: "pipe" });

		const recipe = /`(mkdir -p \$TMPDIR\/try [^`]*)`/.exec(noGitPrompt("worker-1"))![1]!;
		expect(asTheUserRuns("<the project folder>")).toContain(`: ${recipe}.`);
		const as = (command: string) =>
			recipe.replace("<the project folder>/<file>", join(project, "data.csv")).replace("<the command>", command);
		for (const command of [as("bash right.sh"), as("bash climbs.sh")])
			expect(refused(command, folder), command).toBeUndefined();
		// Twice, since it is run again after each change.
		for (const _ of [1, 2]) expect(bash(as("bash right.sh"))).toBe("12\n");
		// The way up works where the program was made, which is why its author sent it, and not as the user runs it.
		expect(bash("bash climbs.sh")).toBe("12\n");
		expect(() => bash(as("bash climbs.sh"))).toThrow(/No such file/);

		const leaves = (dir: string) =>
			`Refused: cd ${dir} leaves your workspace (${own}) or your scratch folder ($TMPDIR, ${tmp}). Run every command there; to read files elsewhere, name them by path (cat <path>).`;
		for (const dir of [project, join(project, "docs")])
			expect(refused(`cd ${dir} && bash ${own}/right.sh`, folder)).toBe(`${leaves(dir)} ${asTheUserRuns(project)}`);
		// Elsewhere there is nothing that the user will run it with, and without git there are no commits to look at.
		for (const dir of ["/opt", join(itsRun, "copies", "worker-2", "0123")])
			expect(refused(`cd ${dir} && ls`, folder)).toBe(leaves(dir));
	});
});

describe("other agents' files", () => {
	const host = join(root, "host");
	const env = { ...worker.env, PI_CODING_AGENT_DIR: join(host, "agent") };
	const agents = join(host, "agent", "agents");
	for (const id of ["worker-2", "verifier", "coordinator"]) mkdirSync(join(agents, id), { recursive: true });
	const mine = join(agents, "worker-2");
	const theirs = join(agents, "verifier", "memory.md");
	const ctx: GuardContext = { ...worker, env, home: mine, others: othersFiles("worker-2", { env }) };

	it("refuse a member's commands that name another agent's SOUL.md or memory.md", () => {
		expect(bashRefusal(`cat ${theirs}`, ctx)).toBe(
			`Refused: ${theirs} is @verifier's own: only @verifier reads or changes its SOUL.md and memory.md, and only its process uses its key.`,
		);
		expect(bashRefusal(`echo hi >> ${theirs}`, ctx)).toContain("is @verifier's own");
		expect(bashRefusal(`diff --from-file=${theirs} notes.txt`, ctx)).toContain("is @verifier's own");
		expect(bashRefusal(`grep -r note ${agents}`, ctx)).toContain("holds every agent's own folder");
		expect(bashRefusal(`cd ${agents} && cat verifier/SOUL.md`, ctx)).toContain("holds every agent's own folder");
		expect(bashRefusal(`bash -c "cat ${theirs}"`, ctx)).toContain("is @verifier's own");
	});

	it("let a member read and change its own, and nothing else outside its workspace", () => {
		expect(bashRefusal(`cat ${join(mine, "SOUL.md")} ${join(mine, "memory.md")}`, ctx)).toBeUndefined();
		expect(bashRefusal(`echo "- 2026-12-18: the tests need make" >> ${join(mine, "memory.md")}`, ctx)).toBeUndefined();
		expect(bashRefusal(`echo x > ${join(host, "elsewhere.txt")}`, ctx)).toMatch(/^Refused/);
	});

	it("refuse a command that names the member's key or the user's socket, in a 9P dial string too", () => {
		const socket = join(root, "srv", "user");
		const c: GuardContext = { ...ctx, others: othersFiles("worker-2", { env, userSocket: socket }) };
		expect(bashRefusal(`cat ${join(mine, "key")}`, c)).toContain("is your secret key");
		expect(bashRefusal(`9p -a unix!${socket} write board/post`, c)).toContain("is the user's socket for the shell");
		expect(bashRefusal(`9p -a 'unix!${socket}' rdwr board/post`, c)).toContain("is the user's socket");
		expect(bashRefusal(`9p --addr=unix!${socket} read goal`, c)).toContain("is the user's socket");
		expect(bashRefusal(`9p -a unix!${join(root, "srv", "swarm")} read board/log`, c)).toBeUndefined();
		const others = othersFiles("coordinator", { env, userSocket: socket });
		expect(othersRefusal(`9p -a unix!${socket} write board/post`, root, others, env)).toContain("is the user's socket");
	});

	it("refuse any agent's command that would change which computers the user accepts", () => {
		const ndb = join(host, "agent", "ndb");
		const file = join(ndb, "hosts");
		const line = `sys=evil pubkey=${"a".repeat(64)} addr=tcp!evil.example!5640`;
		const commands = [
			`echo '${line}' >> ${file}`,
			`printf 'x' | tee -a ${file}`,
			`cp hosts ${ndb}/`,
			`cd ${ndb} && echo '${line}' > hosts`,
			`bash -c "sed -i 1d ${file}"`,
			`ln -s ${file} here`,
			`cat <<EOF > ${join(ndb, "names")}\nname=x\nEOF`,
		];
		for (const others of [othersFiles("coordinator", { env }), usersFiles(env)])
			for (const c of commands) expect(othersRefusal(c, root, others, env), c).toContain("computers the user accepts");
		for (const c of commands) expect(bashRefusal(c, ctx), c).toMatch(/^Refused/);
		// The registry itself is for every agent to ask.
		const ask = `ndbquery -f ${join(ndb, "agents")} skill verifier agent`;
		expect(othersRefusal(ask, root, usersFiles(env), env)).toBeUndefined();
		expect(bashRefusal(ask, ctx)).toBeUndefined();
	});

	it("refuse any agent's command that does what is the user's alone, in a file or in a Pi of its own", () => {
		const ndb = join(host, "agent", "ndb");
		const files = [
			`echo 'pubkey=${"a".repeat(64)}' >> ${join(ndb, "revoked")}`,
			`rm ${join(ndb, "revoked")}`,
			`sh -c "sed -i 1d ${join(ndb, "keys")}"`,
		];
		const pi = [
			"pi -p '/swarm revoke ada'",
			`pi -p "/swarm new-key user"`,
			"tmux send-keys -t pi '/swarm  revoke ada' Enter",
			"tmux send-keys -t pi /swarm\\ new-key\\ ada Enter",
			"printf '/swarm revoke\n' | pi",
			"pi -p '/swarm clone ada'",
			'tmux send-keys -t pi "/swarm clone ada ada-2" Enter',
		];
		for (const others of [othersFiles("coordinator", { env }), usersFiles(env)]) {
			for (const c of files) expect(othersRefusal(c, root, others, env), c).toContain("which keys the user does not");
			for (const c of pi) expect(othersRefusal(c, root, others, env), c).toMatch(/ (is|are) the user's: only they /);
		}
		for (const c of [...files, ...pi]) expect(bashRefusal(c, ctx), c).toMatch(/^Refused/);
		// Words that only look alike are nobody's.
		for (const c of [
			"grep -rn 'swarm revoke' docs",
			"ls src/swarm/new-key",
			"git log --grep='/swarm revoked'",
			"git clone ~/swarm",
		]) {
			expect(othersRefusal(c, root, usersFiles(env), env), c).toBeUndefined();
			expect(bashRefusal(c, ctx), c).toBeUndefined();
		}
	});

	it("refuse the coordinator's commands that name a member's files, in a shell script too", () => {
		const sessions = join(runDir, "sessions");
		const others = othersFiles("coordinator", { env, sessions: { root: sessions } });
		expect(othersRefusal(`cat ${join(agents, "verifier", "SOUL.md")}`, root, others, env)).toContain(
			"is @verifier's own",
		);
		expect(othersRefusal(`sh -c 'tail ${join(sessions, "worker-1", "s.jsonl")}'`, root, others, env)).toContain(
			"is in the run's sessions",
		);
		expect(othersRefusal(`cat ${join(agents, "coordinator", "memory.md")}`, root, others, env)).toBeUndefined();
		expect(othersRefusal("git log --oneline && cat src/app.py", root, others, env)).toBeUndefined();
		const memory = join(agents, "verifier", "memory.md");
		for (const command of [
			`cat < ${memory}`,
			`M=${memory}; cat $M`,
			`python3 -c "print(open('${memory}').read())"`,
			`cat ${agents}/verifier/*.md`,
		])
			expect(othersRefusal(command, root, others, env), command).toContain("is @verifier's own");
		expect(othersRefusal(`for a in verifier; do cat ${agents}/$a/SOUL.md; done`, root, others, env)).toContain(
			"holds every agent's own folder",
		);
	});

	it("take a script on the command line, too long for the name of a file", () => {
		// What a coordinator ran in a real run: the guard's lstat failed, and the command with it.
		const script = `\nfrom itertools import combinations\n${"c = 0  # how many\n".repeat(20)}print(c)\n`;
		const others = othersFiles("coordinator", { env });
		expect(othersRefusal(`python3 -c "${script}"`, root, others, env)).toBeUndefined();
		expect(bashRefusal(`python3 -c "${script}"`, ctx)).toBeUndefined();
		const long = "x".repeat(300);
		expect(bashRefusal(`cat ${agents}/verifier/${long}`, ctx)).toContain("is @verifier's own");
		expect(bashRefusal(`touch ${join(host, long)}`, ctx)).toMatch(/^Refused/);
	});

	it("do not ask the disk about each part of a text too long to be a path", () => {
		const parts = "/a".repeat(5_000);
		symlinkSync(agents, join(root, "to-agents"));
		const ask = vi.spyOn(fs, "lstatSync");
		syncBuiltinESMExports();
		try {
			expect(landsAt(`${root}/to-agents${parts}`)).toBe(`${landsAt(agents)}${parts}`);
			expect(landsAt(`/${"x".repeat(5000)}/y`)).toBe(`/${"x".repeat(5000)}/y`);
			expect(ask.mock.calls.length).toBeLessThan(3_000);
		} finally {
			ask.mockRestore();
			syncBuiltinESMExports();
		}
		expect(bashRefusal(`cat ${root}/to-agents/verifier${parts}`, ctx)).toContain("is @verifier's own");
	});
});
