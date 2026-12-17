/*
 * barras [-t medida] [título] — gráfico de barras horizontais.
 *
 * Lê na entrada um CSV nome,linha,linhas (com cabeçalho), como o
 * que o pesquisador produz, e escreve na saída uma imagem do Plan 9
 * (image(6)) com uma barra por função, da maior para a menor:
 *
 *	barras cat.c <funcoes.csv | topng >tamanhos.png
 *
 * A medida, em negrito no topo, é "linhas por função" se o -t não
 * disser outra; o graficos desenha qualquer coluna assim.
 *
 * Usa a libmemdraw e as subfontes lucsans do plan9port, então não
 * precisa de tela nem de devdraw.
 */
#include <u.h>
#include <libc.h>
#include <draw.h>
#include <memdraw.h>
#include <bio.h>

enum {
	Largmin		= 560,
	Marg		= 16,
	Faixa		= 24,	/* altura de cada linha do gráfico */
	Grossura	= 14,	/* espessura da barra: sobra ar na faixa */
	Raio		= 4,	/* ponta arredondada; a base fica reta */
	Max		= 30,
};

/* tema claro: superfície, textos, série única, eixo */
enum {
	Csuperficie	= 0xFFFFFFFF,
	Ctexto		= 0x191919FF,
	Ctexto2		= 0x666666FF,
	Cserie		= 0x257DE0FF,
	Ceixo		= 0xC8C8C8FF,
};

typedef struct Item Item;
struct Item {
	char	*nome;
	int	v;
};

Memimage*
cor(u32int rgba)
{
	Memimage *m;

	m = allocmemimage(Rect(0, 0, 1, 1), RGB24);
	if(m == nil)
		sysfatal("allocmemimage: %r");
	m->flags |= Frepl;
	m->clipr = Rect(-0x3FFFFFF, -0x3FFFFFF, 0x3FFFFFF, 0x3FFFFFF);
	memfillcolor(m, rgba);
	return m;
}

Memsubfont*
fonte(char *nome)
{
	Memsubfont *f;
	char *s;

	s = unsharp(smprint("#9/font/lucsans/%s", nome));
	if((f = openmemsubfont(s)) == nil)
		sysfatal("openmemsubfont %s: %r", s);
	return f;
}

int
cmp(const void *a, const void *b)
{
	return ((Item*)b)->v - ((Item*)a)->v;
}

void
fill(Memimage *dst, Rectangle r, Memimage *c)
{
	memimagedraw(dst, r, c, ZP, memopaque, ZP, S);
}

/* barra com a base reta em x0 e a ponta arredondada em x1 */
void
barra(Memimage *dst, int x0, int x1, int y0, int y1, Memimage *c)
{
	static int recuo[Raio] = {2, 1, 0, 0};
	int d;

	if(x1 - x0 <= Raio){
		fill(dst, Rect(x0, y0, x1, y1), c);
		return;
	}
	fill(dst, Rect(x0, y0, x1-Raio, y1), c);
	for(d = 0; d < Raio; d++)
		fill(dst, Rect(x1-1-d, y0+recuo[d], x1-d, y1-recuo[d]), c);
}

static void
usage(void)
{
	fprint(2, "usage: barras [-t medida] [título]\n");
	exits("usage");
}

void
main(int argc, char **argv)
{
	Biobuf *b;
	char *l, *f[4], *nota, *sub, *medida, *menores, num[16];
	Item *it;
	int n, na, i, w, wnome, wval, x0, x1, y, y0, ty, larg, W, H, max;
	Memsubfont *fr, *fb;
	Memimage *img, *csup, *ctex, *ctex2, *cser, *ceixo;
	Point p;

	medida = "linhas por função";
	menores = "funções menores";
	ARGBEGIN{
	case 't':
		medida = EARGF(usage());
		menores = "menores";
		break;
	default:
		usage();
	}ARGEND
	if(argc > 1)
		usage();

	memimageinit();
	fr = fonte("lsr.14");
	fb = fonte("lsb.14");

	if((b = Bfdopen(0, OREAD)) == nil)
		sysfatal("Bfdopen: %r");
	it = nil;
	n = na = 0;
	while((l = Brdstr(b, '\n', 1)) != nil){
		if(getfields(l, f, nelem(f), 0, ",") != 3 || strcmp(f[0], "nome") == 0){
			free(l);
			continue;
		}
		if(n == na){
			na = 2*na + 16;
			if((it = realloc(it, na*sizeof it[0])) == nil)
				sysfatal("realloc: %r");
		}
		it[n].nome = l;		/* getfields pôs o NUL depois do nome */
		it[n].v = atoi(f[2]);
		n++;
	}
	if(n == 0)
		sysfatal("nenhuma função na entrada");
	qsort(it, n, sizeof it[0], cmp);
	nota = nil;
	if(n > Max){
		nota = smprint("e mais %d %s", n - Max, menores);
		n = Max;
	}
	max = it[0].v > 0 ? it[0].v : 1;

	wnome = 0;
	for(i = 0; i < n; i++)
		if((w = memsubfontwidth(fr, it[i].nome).x) > wnome)
			wnome = w;
	snprint(num, sizeof num, "%d", max);
	wval = memsubfontwidth(fr, num).x + 8;
	x0 = Marg + wnome + 10;
	W = x0 + 360 + wval + Marg;
	if(W < Largmin)
		W = Largmin;
	larg = W - x0 - wval - Marg;
	H = Marg + fb->height + 12 + n*Faixa + (nota != nil ? fr->height + 4 : 0) + Marg;

	if((img = allocmemimage(Rect(0, 0, W, H), RGB24)) == nil)
		sysfatal("allocmemimage: %r");
	csup = cor(Csuperficie);
	ctex = cor(Ctexto);
	ctex2 = cor(Ctexto2);
	cser = cor(Cserie);
	ceixo = cor(Ceixo);
	fill(img, img->r, csup);

	/* título: a medida em negrito, o arquivo em texto secundário */
	p = memimagestring(img, Pt(Marg, Marg), ctex, ZP, fb, medida);
	if(argc > 0){
		sub = smprint("  ·  %s", argv[0]);
		memimagestring(img, p, ctex2, ZP, fr, sub);
	}

	y = Marg + fb->height + 12;
	fill(img, Rect(x0-1, y, x0, y + n*Faixa), ceixo);	/* a base comum */
	for(i = 0; i < n; i++){
		y0 = y + i*Faixa + (Faixa - Grossura)/2;
		x1 = x0 + (it[i].v*larg + max/2)/max;
		if(x1 <= x0)
			x1 = x0 + 1;
		barra(img, x0, x1, y0, y0 + Grossura, cser);
		ty = y + i*Faixa + (Faixa - fr->height)/2;
		w = memsubfontwidth(fr, it[i].nome).x;
		memimagestring(img, Pt(x0 - 10 - w, ty), ctex, ZP, fr, it[i].nome);
		snprint(num, sizeof num, "%d", it[i].v);
		memimagestring(img, Pt(x1 + 6, ty), ctex, ZP, fr, num);
	}
	if(nota != nil)
		memimagestring(img, Pt(x0, y + n*Faixa + 4), ctex2, ZP, fr, nota);

	if(writememimage(1, img) < 0)
		sysfatal("writememimage: %r");
	exits(nil);
}
