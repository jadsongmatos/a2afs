/*
 * a2afs — o protocolo A2A como servidor de arquivos 9P.
 *
 * Um estado, duas visões:
 *	cliente	exportada na rede (padrão tcp!*!5640)
 *	agente	serviço local a2afs.agent: fila de trabalho, in, out
 *		e os verbos do agente no ctl
 *
 * Visão do cliente:
 *	card				descritor do agente (ndb)
 *	skills/<id>/			name description tags examples inputmodes outputmodes
 *	events				log de todas as tarefas ("<n> state <s>")
 *	tasks/clone			abrir aloca uma tarefa; o fd vira o ctl dela
 *	tasks/<n>/ctl			part <tipo> [arquivo] | context <id> | ref <taskId> | send | cancel
 *	tasks/<n>/draft			bytes da parte corrente da mensagem em composição
 *	tasks/<n>/id, context		taskId e contextId do A2A
 *	tasks/<n>/status		state, timestamp, message: um snapshot por open
 *	tasks/<n>/statusmsg		texto da mensagem de status
 *	tasks/<n>/events		log da tarefa; offset = cursor; EOF no estado terminal
 *	tasks/<n>/wait			bloqueia até estado terminal ou interrompido
 *	tasks/<n>/history/<k>/		role id ref <p>/{type,filename,body}
 *	tasks/<n>/artifacts/<k>/	id name type body; artifacts/<id> também acha o k
 *
 * Visão do agente: a mesma árvore sem clone e draft, mais
 *	queue				cada open+read devolve uma tarefa com mensagem nova (bloqueia)
 *	tasks/<n>/in			texto da última mensagem do usuário
 *	tasks/<n>/out			bytes do artefato corrente
 *	tasks/<n>/artifacts/<k>/body	bytes desse artefato: quem escreve vários
 *					artefatos ao mesmo tempo escreve em cada um
 *	tasks/<n>/ctl			state <s> | say <texto> | ask <texto> | auth <texto> |
 *					artifact <nome> <tipo> [id] | done [k|id]
 *
 * Como no upas/fs, um nome que não existe e tem ponto é truncado
 * no primeiro ponto e procurado de novo: body.md é body.
 */
#include <u.h>
#include <libc.h>
#include <fcall.h>
#include <thread.h>
#include <9p.h>
#include <bio.h>
#include <ndb.h>

enum {
	Sunsent,
	Ssubmitted,
	Sworking,
	Sinputreq,
	Sauthreq,
	Scompleted,
	Sfailed,
	Scanceled,
	Srejected,
	Nstate,
};

char *statename[Nstate] = {
[Sunsent]	"unsent",
[Ssubmitted]	"submitted",
[Sworking]	"working",
[Sinputreq]	"input-required",
[Sauthreq]	"auth-required",
[Scompleted]	"completed",
[Sfailed]	"failed",
[Scanceled]	"canceled",
[Srejected]	"rejected",
};

enum {
	Qroot,
	Qcard,
	Qskills,
	Qskill,
	Qsname,
	Qsdesc,
	Qstags,
	Qsexamples,
	Qsinput,
	Qsoutput,
	Qaevents,
	Qqueue,
	Qtasks,
	Qclone,
	Qtask,
	Qctl,
	Qtid,
	Qcontext,
	Qstatus,
	Qstatusmsg,
	Qdraft,
	Qin,
	Qout,
	Qevents,
	Qwait,
	Qhistory,
	Qmsg,
	Qrole,
	Qmid,
	Qmref,
	Qpart,
	Qptype,
	Qpfile,
	Qpbody,
	Qarts,
	Qart,
	Qaid,
	Qaname,
	Qatype,
	Qabody,
	Qmax,
};

enum {
	Vclient = 1,
	Vagent = 2,
	Vboth = 3,
};

typedef struct Tab Tab;
struct Tab {
	char	*name;	/* nil: nome dinâmico */
	int	parent;
	ulong	mode;
	int	views;
};

Tab tab[Qmax] = {
[Qroot]		"/",		-1,		DMDIR|0555,	Vboth,
[Qcard]		"card",		Qroot,		0444,		Vboth,
[Qskills]	"skills",	Qroot,		DMDIR|0555,	Vboth,
[Qskill]	nil,		Qskills,	DMDIR|0555,	Vboth,
[Qsname]	"name",		Qskill,		0444,		Vboth,
[Qsdesc]	"description",	Qskill,		0444,		Vboth,
[Qstags]	"tags",		Qskill,		0444,		Vboth,
[Qsexamples]	"examples",	Qskill,		0444,		Vboth,
[Qsinput]	"inputmodes",	Qskill,		0444,		Vboth,
[Qsoutput]	"outputmodes",	Qskill,		0444,		Vboth,
[Qaevents]	"events",	Qroot,		0444,		Vboth,
[Qqueue]	"queue",	Qroot,		0444,		Vagent,
[Qtasks]	"tasks",	Qroot,		DMDIR|0555,	Vboth,
[Qclone]	"clone",	Qtasks,		0666,		Vclient,
[Qtask]		nil,		Qtasks,		DMDIR|0555,	Vboth,
[Qctl]		"ctl",		Qtask,		0666,		Vboth,
[Qtid]		"id",		Qtask,		0444,		Vboth,
[Qcontext]	"context",	Qtask,		0444,		Vboth,
[Qstatus]	"status",	Qtask,		0444,		Vboth,
[Qstatusmsg]	"statusmsg",	Qtask,		0444,		Vboth,
[Qdraft]	"draft",	Qtask,		0666,		Vclient,
[Qin]		"in",		Qtask,		0444,		Vagent,
[Qout]		"out",		Qtask,		0222,		Vagent,
[Qevents]	"events",	Qtask,		0444,		Vboth,
[Qwait]		"wait",		Qtask,		0444,		Vboth,
[Qhistory]	"history",	Qtask,		DMDIR|0555,	Vboth,
[Qmsg]		nil,		Qhistory,	DMDIR|0555,	Vboth,
[Qrole]		"role",		Qmsg,		0444,		Vboth,
[Qmid]		"id",		Qmsg,		0444,		Vboth,
[Qmref]		"ref",		Qmsg,		0444,		Vboth,
[Qpart]		nil,		Qmsg,		DMDIR|0555,	Vboth,
[Qptype]	"type",		Qpart,		0444,		Vboth,
[Qpfile]	"filename",	Qpart,		0444,		Vboth,
[Qpbody]	"body",		Qpart,		0444,		Vboth,
[Qarts]		"artifacts",	Qtask,		DMDIR|0555,	Vboth,
[Qart]		nil,		Qarts,		DMDIR|0555,	Vboth,
[Qaid]		"id",		Qart,		0444,		Vboth,
[Qaname]	"name",		Qart,		0444,		Vboth,
[Qatype]	"type",		Qart,		0444,		Vboth,
[Qabody]	"body",		Qart,		0444,		Vboth,
};

/* qid.path: tipo | k<<8 | p<<24 | tarefa<<32 | visão<<60 */
#define PATH(type, view, n, k, p)	((uvlong)(type) | (uvlong)(k)<<8 | (uvlong)(p)<<24 | (uvlong)(n)<<32 | (uvlong)(view)<<60)
#define TYPE(path)	((int)((path) & 0xFF))
#define KOF(path)	((int)(((path)>>8) & 0xFFFF))
#define POF(path)	((int)(((path)>>24) & 0xFF))
#define NOF(path)	((int)(((path)>>32) & 0xFFFFFF))
#define VIEW(path)	((int)(((path)>>60) & 1))
#define VBIT(view)	((view) ? Vagent : Vclient)

typedef struct Buf Buf;
typedef struct Part Part;
typedef struct Msg Msg;
typedef struct Art Art;
typedef struct Task Task;
typedef struct Skill Skill;
typedef struct Fidaux Fidaux;
typedef struct Pend Pend;

struct Buf {
	uchar	*p;
	long	n;
	long	cap;
};

struct Part {
	char	*type;
	char	*filename;
	Buf	body;
};

struct Msg {
	char	*role;
	char	*id;
	char	*ref;		/* referenceTaskIds */
	Part	*part;
	int	npart;
};

struct Art {
	char	*id;
	char	*name;
	char	*type;
	Buf	body;
	int	last;
};

struct Task {
	int	num;		/* número local, nunca reutilizado */
	char	*id;		/* taskId; vazio até o primeiro send */
	char	*context;
	char	*ref;		/* referenceTaskIds da mensagem em composição */
	int	state;
	long	mtime;
	ulong	vers;		/* muda a cada transição: qid.vers de status */
	char	*statusmsg;
	int	statusk;	/* índice da mensagem de status no histórico */
	Msg	**hist;
	int	nhist;
	Part	*draft;
	int	ndraft;
	Art	**art;
	int	nart;
	int	cur;		/* artefato corrente do agente (1..nart), 0 se nenhum */
	Buf	log;
};

struct Skill {
	char	*id;
	char	*name;
	char	*desc;
	char	*tags;
	char	*examples;
	char	*input;	/* inputModes; sem eles, os do card */
	char	*output;
};

struct Fidaux {
	char	*snap;		/* conteúdo fixado no open ou na primeira leitura */
	int	have;
};

struct Pend {
	Req	*r;
	Pend	*next;
};

QLock	lk;
Task	**tasks;
int	ntask;
Skill	*skills;
int	nskill;
char	*cardtext;
Buf	alog;		/* log de todas as tarefas */
int	*queue;
int	nqueue;
Pend	*pend;
char	*user;
long	starttime;
Srv	clientsrv;
Srv	agentsrv;

static char Eperm[] = "permission denied";

static void
bufadd(Buf *b, void *p, long n)
{
	if(b->n + n > b->cap){
		b->cap = 2*(b->n + n) + 64;
		b->p = erealloc9p(b->p, b->cap);
	}
	memmove(b->p + b->n, p, n);
	b->n += n;
}

static void
vlogto(Buf *b, char *fmt, va_list arg)
{
	char *s;

	s = vsmprint(fmt, arg);
	bufadd(b, s, strlen(s));
	bufadd(b, "\n", 1);
	free(s);
}

static void
tasklog(Task *t, char *fmt, ...)
{
	va_list arg;

	va_start(arg, fmt);
	vlogto(&t->log, fmt, arg);
	va_end(arg);
}

static void
agentlog(char *fmt, ...)
{
	va_list arg;

	va_start(arg, fmt);
	vlogto(&alog, fmt, arg);
	va_end(arg);
}

static char*
uuid(void)
{
	uchar b[16];
	int i;

	for(i = 0; i < 16; i++)
		b[i] = lrand();
	b[6] = (b[6] & 0x0F) | 0x40;
	b[8] = (b[8] & 0x3F) | 0x80;
	return smprint("%.2ux%.2ux%.2ux%.2ux-%.2ux%.2ux-%.2ux%.2ux-%.2ux%.2ux-%.2ux%.2ux%.2ux%.2ux%.2ux%.2ux",
		b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
		b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
}

static int
terminal(int s)
{
	return s == Scompleted || s == Sfailed || s == Scanceled || s == Srejected;
}

static int
interrupted(int s)
{
	return s == Sinputreq || s == Sauthreq;
}

static Task*
gettask(int n)
{
	if(n < 1 || n > ntask)
		return nil;
	return tasks[n];
}

static Msg*
getmsg(Task *t, int k)
{
	if(t == nil || k < 1 || k > t->nhist)
		return nil;
	return t->hist[k-1];
}

static Part*
getpart(Task *t, int k, int p)
{
	Msg *m;

	m = getmsg(t, k);
	if(m == nil || p < 1 || p > m->npart)
		return nil;
	return &m->part[p-1];
}

static Art*
getart(Task *t, int k)
{
	if(t == nil || k < 1 || k > t->nart)
		return nil;
	return t->art[k-1];
}

static Task*
newtask(void)
{
	Task *t;

	t = emalloc9p(sizeof *t);
	tasks = erealloc9p(tasks, (ntask+2)*sizeof tasks[0]);
	t->num = ++ntask;
	tasks[t->num] = t;
	t->id = estrdup9p("");
	t->context = estrdup9p("");
	t->ref = estrdup9p("");
	t->statusmsg = estrdup9p("");
	t->state = Sunsent;
	t->mtime = time(0);
	return t;
}

static void
chstate(Task *t, int s)
{
	t->state = s;
	t->mtime = time(0);
	t->vers++;
	tasklog(t, "state %s", statename[s]);
	agentlog("%d state %s", t->num, statename[s]);
}

static int
addmsg(Task *t, Msg *m)
{
	t->hist = erealloc9p(t->hist, (t->nhist+1)*sizeof t->hist[0]);
	t->hist[t->nhist++] = m;
	tasklog(t, "message %d %s", t->nhist, m->role);
	agentlog("%d message %d %s", t->num, t->nhist, m->role);
	return t->nhist;
}

static Msg*
textmsg(char *role, char *text)
{
	Msg *m;

	m = emalloc9p(sizeof *m);
	m->role = estrdup9p(role);
	m->id = uuid();
	m->ref = estrdup9p("");
	m->part = emalloc9p(sizeof m->part[0]);
	m->npart = 1;
	m->part[0].type = estrdup9p("text/plain");
	m->part[0].filename = estrdup9p("");
	bufadd(&m->part[0].body, text, strlen(text));
	bufadd(&m->part[0].body, "\n", 1);
	return m;
}

/*
 * Leituras bloqueantes ficam pendentes até que uma mudança
 * de estado as satisfaça (kick) ou até um Tflush.
 */
static int tryread(Req*);

static void
kick(void)
{
	Pend **l, *p;

	for(l = &pend; (p = *l) != nil; ){
		if(tryread(p->r)){
			*l = p->next;
			free(p);
		}else
			l = &p->next;
	}
}

static void
addpend(Req *r)
{
	Pend *p, **l;

	p = emalloc9p(sizeof *p);
	p->r = r;
	for(l = &pend; *l != nil; l = &(*l)->next)
		;
	*l = p;
}

static ulong
fmode(uvlong path)
{
	if(TYPE(path) == Qabody && VIEW(path))
		return 0644;
	return tab[TYPE(path)].mode;
}

static Art*
artbyid(Task *t, char *id, int *kp)
{
	int i;

	if(t == nil)
		return nil;
	for(i = 0; i < t->nart; i++)
		if(strcmp(t->art[i]->id, id) == 0){
			if(kp != nil)
				*kp = i+1;
			return t->art[i];
		}
	return nil;
}

static void
mkqid(Qid *q, uvlong path, ulong vers)
{
	q->path = path;
	q->vers = vers;
	q->type = (tab[TYPE(path)].mode & DMDIR) ? QTDIR : QTFILE;
}

static char*
filename(uvlong path)
{
	switch(TYPE(path)){
	case Qskill:
		return smprint("%s", skills[KOF(path)-1].id);
	case Qtask:
		return smprint("%d", NOF(path));
	case Qmsg:
	case Qart:
		return smprint("%d", KOF(path));
	case Qpart:
		return smprint("%d", POF(path));
	}
	return estrdup9p(tab[TYPE(path)].name);
}

static void
fillstat(Dir *d, uvlong path)
{
	Task *t;
	Part *p;
	Art *a;
	ulong vers;

	memset(d, 0, sizeof *d);
	t = gettask(NOF(path));
	vers = 0;
	if(t != nil && (TYPE(path) == Qstatus || TYPE(path) == Qevents || TYPE(path) == Qtask))
		vers = t->vers;
	mkqid(&d->qid, path, vers);
	d->mode = fmode(path);
	d->atime = d->mtime = t != nil ? t->mtime : starttime;
	d->name = filename(path);
	d->uid = estrdup9p(user);
	d->gid = estrdup9p(user);
	d->muid = estrdup9p("");
	switch(TYPE(path)){
	case Qpbody:
		if((p = getpart(t, KOF(path), POF(path))) != nil)
			d->length = p->body.n;
		break;
	case Qabody:
		if((a = getart(t, KOF(path))) != nil)
			d->length = a->body.n;
		break;
	}
}

static int
isnum(char *s)
{
	if(*s == 0)
		return 0;
	for(; *s; s++)
		if(*s < '0' || *s > '9')
			return 0;
	return 1;
}

static uvlong
parent(uvlong path)
{
	int view, n, k;

	view = VIEW(path);
	n = NOF(path);
	k = KOF(path);
	switch(TYPE(path)){
	case Qskill:
		return PATH(Qskills, view, 0, 0, 0);
	case Qtask:
		return PATH(Qtasks, view, 0, 0, 0);
	case Qhistory:
	case Qarts:
		return PATH(Qtask, view, n, 0, 0);
	case Qmsg:
		return PATH(Qhistory, view, n, 0, 0);
	case Qpart:
		return PATH(Qmsg, view, n, k, 0);
	case Qart:
		return PATH(Qarts, view, n, 0, 0);
	}
	return PATH(Qroot, view, 0, 0, 0);
}

static char*
walk1(uvlong path, char *name, Qid *qid)
{
	int type, view, n, k, p, i;
	Task *t;
	Msg *m;

	type = TYPE(path);
	view = VIEW(path);
	n = NOF(path);
	k = KOF(path);
	p = POF(path);
	if(!(tab[type].mode & DMDIR))
		return "not a directory";
	if(strcmp(name, "..") == 0){
		mkqid(qid, parent(path), 0);
		return nil;
	}
	for(i = 0; i < Qmax; i++)
		if(tab[i].parent == type && tab[i].name != nil
		&& (tab[i].views & VBIT(view)) && strcmp(tab[i].name, name) == 0){
			mkqid(qid, PATH(i, view, n, k, p), 0);
			return nil;
		}
	t = gettask(n);
	switch(type){
	case Qskills:
		for(i = 0; i < nskill; i++)
			if(strcmp(skills[i].id, name) == 0){
				mkqid(qid, PATH(Qskill, view, 0, i+1, 0), 0);
				return nil;
			}
		break;
	case Qtasks:
		if(isnum(name) && gettask(atoi(name)) != nil){
			mkqid(qid, PATH(Qtask, view, atoi(name), 0, 0), 0);
			return nil;
		}
		break;
	case Qhistory:
		if(isnum(name) && getmsg(t, atoi(name)) != nil){
			mkqid(qid, PATH(Qmsg, view, n, atoi(name), 0), 0);
			return nil;
		}
		break;
	case Qmsg:
		m = getmsg(t, k);
		if(m != nil && isnum(name) && atoi(name) >= 1 && atoi(name) <= m->npart){
			mkqid(qid, PATH(Qpart, view, n, k, atoi(name)), 0);
			return nil;
		}
		break;
	case Qarts:
		if(isnum(name) && getart(t, atoi(name)) != nil){
			mkqid(qid, PATH(Qart, view, n, atoi(name), 0), 0);
			return nil;
		}
		/* o artifactId também acha o artefato */
		if(!isnum(name) && artbyid(t, name, &i) != nil){
			mkqid(qid, PATH(Qart, view, n, i, 0), 0);
			return nil;
		}
		break;
	}
	return "file does not exist";
}

static char*
fswalk1(Fid *fid, char *name, Qid *qid)
{
	char buf[256], *dot, *err;

	qlock(&lk);
	err = walk1(fid->qid.path, name, qid);
	if(err != nil && (dot = strchr(name, '.')) != nil && dot != name && strlen(name) < sizeof buf){
		/* como o upas/fs: body.md e body.png são body */
		strcpy(buf, name);
		buf[dot-name] = 0;
		err = walk1(fid->qid.path, buf, qid);
	}
	qunlock(&lk);
	return err;
}

static int
dirgen(int i, Dir *d, void *aux)
{
	uvlong path;
	int type, view, n, k, p, j;
	Task *t;
	Msg *m;

	path = (uvlong)(uintptr)aux;
	type = TYPE(path);
	view = VIEW(path);
	n = NOF(path);
	k = KOF(path);
	p = POF(path);
	for(j = 0; j < Qmax; j++){
		if(tab[j].parent != type || tab[j].name == nil || !(tab[j].views & VBIT(view)))
			continue;
		if(i-- == 0){
			fillstat(d, PATH(j, view, n, k, p));
			return 0;
		}
	}
	t = gettask(n);
	switch(type){
	case Qskills:
		if(i < nskill){
			fillstat(d, PATH(Qskill, view, 0, i+1, 0));
			return 0;
		}
		break;
	case Qtasks:
		if(i < ntask){
			fillstat(d, PATH(Qtask, view, i+1, 0, 0));
			return 0;
		}
		break;
	case Qhistory:
		if(t != nil && i < t->nhist){
			fillstat(d, PATH(Qmsg, view, n, i+1, 0));
			return 0;
		}
		break;
	case Qmsg:
		m = getmsg(t, k);
		if(m != nil && i < m->npart){
			fillstat(d, PATH(Qpart, view, n, k, i+1));
			return 0;
		}
		break;
	case Qarts:
		if(t != nil && i < t->nart){
			fillstat(d, PATH(Qart, view, n, i+1, 0));
			return 0;
		}
		break;
	}
	return -1;
}

/*
 * as partes de texto da última mensagem do usuário, byte a byte. Não
 * pode ser fmtprint("%.*s"): no fmt do Plan 9 a precisão conta runas,
 * e um texto com acentos leria além do fim do corpo, que não termina
 * em zero
 */
static char*
lastusertext(Task *t)
{
	Msg *m;
	Buf *b;
	char *s;
	long n;
	int i, j;

	for(i = t->nhist-1; i >= 0; i--){
		m = t->hist[i];
		if(strcmp(m->role, "user") != 0)
			continue;
		n = 0;
		for(j = 0; j < m->npart; j++)
			if(strncmp(m->part[j].type, "text/", 5) == 0)
				n += m->part[j].body.n;
		s = emalloc9p(n+1);
		n = 0;
		for(j = 0; j < m->npart; j++)
			if(strncmp(m->part[j].type, "text/", 5) == 0){
				b = &m->part[j].body;
				memmove(s+n, b->p, b->n);
				n += b->n;
			}
		s[n] = 0;
		return s;
	}
	return estrdup9p("");
}

/* conteúdo dos arquivos pequenos, fixado no open */
static char*
gentext(uvlong path)
{
	Task *t;
	Msg *m;
	Part *p;
	Art *a;
	Skill *s;
	Fmt f;
	int i;

	t = gettask(NOF(path));
	switch(TYPE(path)){
	case Qcard:
		return estrdup9p(cardtext);
	case Qsname:
	case Qsdesc:
	case Qstags:
	case Qsexamples:
	case Qsinput:
	case Qsoutput:
		s = &skills[KOF(path)-1];
		switch(TYPE(path)){
		case Qsname:	return smprint("%s\n", s->name);
		case Qsdesc:	return smprint("%s\n", s->desc);
		case Qstags:	return smprint("%s\n", s->tags);
		case Qsinput:	return smprint("%s\n", s->input);
		case Qsoutput:	return smprint("%s\n", s->output);
		default:	return smprint("%s\n", s->examples);
		}
	case Qctl:
		return smprint("%d\n", t->num);
	case Qtid:
		return t->id[0] ? smprint("%s\n", t->id) : estrdup9p("");
	case Qcontext:
		return t->context[0] ? smprint("%s\n", t->context) : estrdup9p("");
	case Qstatus:
		fmtstrinit(&f);
		fmtprint(&f, "state %s\ntimestamp %ld\n", statename[t->state], t->mtime);
		if(t->statusk)
			fmtprint(&f, "message %d\n", t->statusk);
		return fmtstrflush(&f);
	case Qstatusmsg:
		return t->statusmsg[0] ? smprint("%s\n", t->statusmsg) : estrdup9p("");
	case Qdraft:
		fmtstrinit(&f);
		for(i = 0; i < t->ndraft; i++)
			fmtprint(&f, "%d %s %s %ld\n", i+1, t->draft[i].type,
				t->draft[i].filename[0] ? t->draft[i].filename : "-", t->draft[i].body.n);
		return fmtstrflush(&f);
	case Qin:
		return lastusertext(t);
	case Qrole:
	case Qmid:
		m = getmsg(t, KOF(path));
		return smprint("%s\n", TYPE(path) == Qrole ? m->role : m->id);
	case Qmref:
		m = getmsg(t, KOF(path));
		return m->ref[0] ? smprint("%s\n", m->ref) : estrdup9p("");
	case Qptype:
	case Qpfile:
		p = getpart(t, KOF(path), POF(path));
		if(TYPE(path) == Qptype)
			return smprint("%s\n", p->type);
		return p->filename[0] ? smprint("%s\n", p->filename) : estrdup9p("");
	case Qaid:
	case Qaname:
	case Qatype:
		a = getart(t, KOF(path));
		switch(TYPE(path)){
		case Qaid:	return smprint("%s\n", a->id);
		case Qaname:	return smprint("%s\n", a->name);
		default:	return smprint("%s\n", a->type);
		}
	}
	return nil;
}

static void
fsattach(Req *r)
{
	int view;

	view = r->srv == &agentsrv;
	mkqid(&r->fid->qid, PATH(Qroot, view, 0, 0, 0), 0);
	r->ofcall.qid = r->fid->qid;
	respond(r, nil);
}

static void
fsopen(Req *r)
{
	uvlong path;
	int type, mode;
	Task *t;
	Fidaux *fa;

	path = r->fid->qid.path;
	type = TYPE(path);
	mode = r->ifcall.mode & 3;
	if((mode == OWRITE || mode == ORDWR) && !(fmode(path) & 0222)){
		respond(r, Eperm);
		return;
	}
	if((mode == OREAD || mode == ORDWR) && !(fmode(path) & 0444)){
		respond(r, Eperm);
		return;
	}
	qlock(&lk);
	if(type == Qclone){
		/* como /net/tcp/clone: o fd aberto passa a ser o ctl da tarefa nova */
		t = newtask();
		path = PATH(Qctl, VIEW(path), t->num, 0, 0);
		mkqid(&r->ofcall.qid, path, 0);
	}
	fa = emalloc9p(sizeof *fa);
	fa->snap = gentext(path);
	r->fid->aux = fa;
	qunlock(&lk);
	respond(r, nil);
}

/*
 * Não se criam arquivos no a2afs. Mas no Plan 9 criar um arquivo
 * que já existe é abri-lo truncado, e o 9pfuse traduz todo
 * open(O_CREAT) do Linux (o > do shell) em Tcreate: então Tcreate
 * de um nome existente vira o Topen dele.
 */
static void
fscreate(Req *r)
{
	char *err;
	Qid q;

	qlock(&lk);
	err = walk1(r->fid->qid.path, r->ifcall.name, &q);
	qunlock(&lk);
	if(err != nil){
		respond(r, "create prohibited");
		return;
	}
	r->fid->qid = q;
	r->ofcall.qid = q;
	fsopen(r);
}

/* responde e devolve 1, ou devolve 0 se a leitura deve esperar */
static int
tryread(Req *r)
{
	uvlong path;
	Fidaux *fa;
	Task *t;
	Part *p;
	Art *a;

	path = r->fid->qid.path;
	fa = r->fid->aux;
	t = gettask(NOF(path));
	switch(TYPE(path)){
	case Qaevents:
		if(r->ifcall.offset < alog.n){
			readbuf(r, alog.p, alog.n);
			respond(r, nil);
			return 1;
		}
		return 0;
	case Qevents:
		if(r->ifcall.offset < t->log.n || terminal(t->state)){
			readbuf(r, t->log.p, t->log.n);
			respond(r, nil);
			return 1;
		}
		return 0;
	case Qwait:
		if(!fa->have){
			if(!terminal(t->state) && !interrupted(t->state))
				return 0;
			free(fa->snap);
			fa->snap = smprint("%s\n", statename[t->state]);
			fa->have = 1;
		}
		readstr(r, fa->snap);
		respond(r, nil);
		return 1;
	case Qqueue:
		if(!fa->have){
			if(nqueue == 0)
				return 0;
			free(fa->snap);
			fa->snap = smprint("%d\n", queue[0]);
			memmove(queue, queue+1, --nqueue * sizeof queue[0]);
			fa->have = 1;
		}
		readstr(r, fa->snap);
		respond(r, nil);
		return 1;
	case Qpbody:
		p = getpart(t, KOF(path), POF(path));
		readbuf(r, p->body.p, p->body.n);
		respond(r, nil);
		return 1;
	case Qabody:
		/* devolve o que já existe; quem acompanha o streaming lê events */
		a = getart(t, KOF(path));
		readbuf(r, a->body.p, a->body.n);
		respond(r, nil);
		return 1;
	}
	if(fa != nil && fa->snap != nil){
		readstr(r, fa->snap);
		respond(r, nil);
	}else
		respond(r, Eperm);
	return 1;
}

static void
fsread(Req *r)
{
	if(r->fid->qid.type & QTDIR){
		qlock(&lk);
		dirread9p(r, dirgen, (void*)(uintptr)r->fid->qid.path);
		qunlock(&lk);
		respond(r, nil);
		return;
	}
	qlock(&lk);
	if(!tryread(r))
		addpend(r);
	qunlock(&lk);
}

static char*
clientctl(Task *t, char *verb, char *rest)
{
	char *f[3];
	int nf;
	Msg *m;

	if(strcmp(verb, "part") == 0){
		nf = tokenize(rest, f, nelem(f));
		if(nf < 1)
			return "usage: part type [filename]";
		t->draft = erealloc9p(t->draft, (t->ndraft+1)*sizeof t->draft[0]);
		memset(&t->draft[t->ndraft], 0, sizeof t->draft[0]);
		t->draft[t->ndraft].type = estrdup9p(f[0]);
		t->draft[t->ndraft].filename = estrdup9p(nf > 1 ? f[1] : "");
		t->ndraft++;
		return nil;
	}
	if(strcmp(verb, "context") == 0){
		if(t->state != Sunsent)
			return "task already sent";
		if(rest[0] == 0)
			return "missing id";
		free(t->context);
		t->context = estrdup9p(rest);
		return nil;
	}
	if(strcmp(verb, "ref") == 0){
		/* vale para a próxima mensagem, como o referenceTaskIds do A2A */
		if(terminal(t->state))
			return "task in terminal state";
		if(rest[0] == 0)
			return "missing id";
		free(t->ref);
		t->ref = estrdup9p(rest);
		return nil;
	}
	if(strcmp(verb, "send") == 0){
		if(terminal(t->state))
			return "task in terminal state";
		if(t->state != Sunsent && !interrupted(t->state))
			return "task not awaiting input";
		if(t->ndraft == 0)
			return "empty message";
		m = emalloc9p(sizeof *m);
		m->role = estrdup9p("user");
		m->id = uuid();
		m->ref = t->ref;
		t->ref = estrdup9p("");
		m->part = t->draft;
		m->npart = t->ndraft;
		t->draft = nil;
		t->ndraft = 0;
		if(t->state == Sunsent){
			free(t->id);
			t->id = uuid();
			if(t->context[0] == 0){
				free(t->context);
				t->context = uuid();
			}
		}
		addmsg(t, m);
		free(t->statusmsg);
		t->statusmsg = estrdup9p("");
		t->statusk = 0;
		chstate(t, Ssubmitted);
		queue = erealloc9p(queue, (nqueue+1)*sizeof queue[0]);
		queue[nqueue++] = t->num;
		return nil;
	}
	if(strcmp(verb, "cancel") == 0){
		if(terminal(t->state))
			return "task not cancelable";
		chstate(t, Scanceled);
		return nil;
	}
	return "unknown control message";
}

static char*
agentctl(Task *t, char *verb, char *rest)
{
	char *f[4];
	int i, k, nf;
	Art *a;

	if(terminal(t->state))
		return t->state == Scanceled ? "task canceled" : "task in terminal state";
	if(strcmp(verb, "state") == 0){
		for(i = Ssubmitted; i < Nstate; i++)
			if(strcmp(rest, statename[i]) == 0){
				chstate(t, i);
				return nil;
			}
		return "unknown state";
	}
	if(strcmp(verb, "say") == 0 || strcmp(verb, "ask") == 0 || strcmp(verb, "auth") == 0){
		if(rest[0] == 0)
			return "missing text";
		k = addmsg(t, textmsg("agent", rest));
		if(verb[0] != 's'){
			free(t->statusmsg);
			t->statusmsg = estrdup9p(rest);
			t->statusk = k;
			chstate(t, verb[0] == 'a' && verb[1] == 's' ? Sinputreq : Sauthreq);
		}
		return nil;
	}
	if(strcmp(verb, "artifact") == 0){
		nf = tokenize(rest, f, nelem(f));
		if(nf != 2 && nf != 3)
			return "usage: artifact name type [id]";
		/* o id é do agente, como o artifactId do A2A; não pode
		 * parecer um número, que é o nome do diretório */
		if(nf == 3 && (isnum(f[2]) || artbyid(t, f[2], nil) != nil))
			return "bad or duplicate artifact id";
		a = emalloc9p(sizeof *a);
		a->id = nf == 3 ? estrdup9p(f[2]) : uuid();
		a->name = estrdup9p(f[0]);
		a->type = estrdup9p(f[1]);
		t->art = erealloc9p(t->art, (t->nart+1)*sizeof t->art[0]);
		t->art[t->nart++] = a;
		t->cur = t->nart;
		tasklog(t, "artifact %d new %s %s", t->nart, a->name, a->type);
		agentlog("%d artifact %d %s %s", t->num, t->nart, a->name, a->type);
		return nil;
	}
	if(strcmp(verb, "done") == 0){
		/* sem argumento, o artefato corrente; senão o k ou o id */
		k = t->cur;
		if(rest[0] != 0){
			k = 0;
			if(isnum(rest))
				k = atoi(rest);
			else
				artbyid(t, rest, &k);
		}
		if((a = getart(t, k)) == nil)
			return rest[0] ? "no such artifact" : "no current artifact";
		if(a->last)
			return "artifact already done";
		a->last = 1;
		tasklog(t, "artifact %d last", k);
		if(k == t->cur)
			t->cur = 0;
		return nil;
	}
	return "unknown control message";
}

static char*
ctlwrite(Task *t, int view, char *data, long n)
{
	char *s, *line, *next, *verb, *rest, *err;

	s = emalloc9p(n+1);
	memmove(s, data, n);
	s[n] = 0;
	err = nil;
	for(line = s; line != nil && err == nil; line = next){
		while(*line == ' ' || *line == '\t' || *line == '\n')
			line++;
		if(*line == 0)
			break;
		verb = line;
		rest = verb + strcspn(verb, " \t\n");
		next = nil;
		if(*rest == '\n'){
			*rest++ = 0;
			next = rest;
			rest--;		/* string vazia dentro do buffer, modificável */
		}else if(*rest != 0){
			*rest++ = 0;
			rest += strspn(rest, " \t");
			/* say/ask/auth levam o resto da escrita; os demais, uma linha */
			if(strcmp(verb, "say") != 0 && strcmp(verb, "ask") != 0 && strcmp(verb, "auth") != 0){
				if((next = strchr(rest, '\n')) != nil)
					*next++ = 0;
			}
		}
		while(*rest != 0 && (rest[strlen(rest)-1] == '\n' || rest[strlen(rest)-1] == ' '))
			rest[strlen(rest)-1] = 0;
		if(view)
			err = agentctl(t, verb, rest);
		else
			err = clientctl(t, verb, rest);
	}
	free(s);
	return err;
}

static void
fswrite(Req *r)
{
	uvlong path;
	char *err;
	int k;
	Task *t;
	Part *p;
	Art *a;

	path = r->fid->qid.path;
	err = nil;
	qlock(&lk);
	t = gettask(NOF(path));
	switch(TYPE(path)){
	case Qctl:
		err = ctlwrite(t, VIEW(path), r->ifcall.data, r->ifcall.count);
		break;
	case Qdraft:
		if(t->ndraft == 0){
			char tp[] = "text/plain";
			clientctl(t, "part", tp);
		}
		p = &t->draft[t->ndraft-1];
		bufadd(&p->body, r->ifcall.data, r->ifcall.count);
		break;
	case Qout:
	case Qabody:
		k = TYPE(path) == Qout ? t->cur : KOF(path);
		if(TYPE(path) == Qabody && !VIEW(path))
			err = Eperm;
		else if(terminal(t->state))
			err = t->state == Scanceled ? "task canceled" : "task in terminal state";
		else if((a = getart(t, k)) == nil)
			err = "no current artifact";
		else if(a->last)
			err = "artifact already done";
		else{
			tasklog(t, "artifact %d append %ld %ud", k, a->body.n, r->ifcall.count);
			bufadd(&a->body, r->ifcall.data, r->ifcall.count);
		}
		break;
	default:
		err = Eperm;
	}
	if(err == nil)
		r->ofcall.count = r->ifcall.count;
	kick();
	qunlock(&lk);
	respond(r, err);
}

static void
fsstat(Req *r)
{
	qlock(&lk);
	fillstat(&r->d, r->fid->qid.path);
	qunlock(&lk);
	respond(r, nil);
}

/* aceita e ignora: o truncamento do O_TRUNC chega como wstat via FUSE */
static void
fswstat(Req *r)
{
	respond(r, nil);
}

static void
fsflush(Req *r)
{
	Pend **l, *p;
	uvlong path;

	qlock(&lk);
	for(l = &pend; (p = *l) != nil; l = &p->next)
		if(p->r == r->oldreq){
			*l = p->next;
			free(p);
			path = r->oldreq->fid->qid.path;
			fprint(2, "a2afs: Tflush: leitura pendente cancelada (%s, tarefa %d)\n",
				tab[TYPE(path)].name, NOF(path));
			respond(r->oldreq, "interrupted");
			break;
		}
	qunlock(&lk);
	respond(r, nil);
}

static void
fsdestroyfid(Fid *f)
{
	Fidaux *fa;

	fa = f->aux;
	if(fa != nil){
		free(fa->snap);
		free(fa);
	}
}

static char*
ndbval(Ndbtuple *t, char *attr)
{
	Ndbtuple *nt;

	nt = ndbfindattr(t, t, attr);
	return estrdup9p(nt != nil ? nt->val : "");
}

static void
loadcard(char *file)
{
	Ndb *db;
	Ndbtuple *t, *nt;
	Skill *s;
	Fmt f;
	char *din, *dout;

	din = dout = nil;
	if((db = ndbopen(file)) == nil)
		sysfatal("ndbopen %s: %r", file);
	fmtstrinit(&f);
	while((t = ndbparse(db)) != nil){
		if(strcmp(t->attr, "skill") == 0){
			skills = erealloc9p(skills, (nskill+1)*sizeof skills[0]);
			s = &skills[nskill++];
			s->id = estrdup9p(t->val);
			s->name = ndbval(t, "name");
			s->desc = ndbval(t, "description");
			s->tags = ndbval(t, "tags");
			s->examples = ndbval(t, "examples");
			s->input = ndbval(t, "inputmodes");
			s->output = ndbval(t, "outputmodes");
		}else{
			if(din == nil && ndbfindattr(t, t, "defaultinput") != nil)
				din = ndbval(t, "defaultinput");
			if(dout == nil && ndbfindattr(t, t, "defaultoutput") != nil)
				dout = ndbval(t, "defaultoutput");
			for(nt = t; nt != nil; nt = nt->entry){
				fmtprint(&f, "%s", nt == t ? "" : "\t");
				if(strpbrk(nt->val, " \t") != nil)
					fmtprint(&f, "%s=\"%s\"\n", nt->attr, nt->val);
				else
					fmtprint(&f, "%s=%s\n", nt->attr, nt->val);
			}
		}
		ndbfree(t);
	}
	cardtext = fmtstrflush(&f);
	ndbclose(db);
	for(s = skills; s < skills+nskill; s++){
		if(s->input[0] == 0 && din != nil){
			free(s->input);
			s->input = estrdup9p(din);
		}
		if(s->output[0] == 0 && dout != nil){
			free(s->output);
			s->output = estrdup9p(dout);
		}
	}
	free(din);
	free(dout);
}

static void
usage(void)
{
	fprint(2, "usage: a2afs [-D] [-a endereço] [-s serviço-do-agente] card.ndb\n");
	threadexitsall("usage");
}

void
threadmain(int argc, char **argv)
{
	char *addr, *agentname;
	Srv fs = {
		.attach = fsattach,
		.walk1 = fswalk1,
		.open = fsopen,
		.create = fscreate,
		.read = fsread,
		.write = fswrite,
		.stat = fsstat,
		.wstat = fswstat,
		.flush = fsflush,
		.destroyfid = fsdestroyfid,
	};

	addr = "tcp!*!5640";
	agentname = "a2afs.agent";
	ARGBEGIN{
	case 'D':
		chatty9p++;
		break;
	case 'a':
		addr = EARGF(usage());
		break;
	case 's':
		agentname = EARGF(usage());
		break;
	default:
		usage();
	}ARGEND
	if(argc != 1)
		usage();

	srand(truerand());
	starttime = time(0);
	user = getuser();
	loadcard(argv[0]);

	clientsrv = fs;
	agentsrv = fs;
	threadpostmountsrv(&agentsrv, agentname, nil, 0);
	clientsrv.foreground = 1;	/* a proc principal serve o cliente */
	threadpostmountsrv(&clientsrv, addr, nil, 0);
	threadexitsall(nil);
}
