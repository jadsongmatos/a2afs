/*
 * plumbcat porta — escuta uma porta do plumber e imprime uma
 * mensagem por linha: origem, destino, dados e atributos.
 * Faz o papel do faces(1) e do page(1) nos testes sem tela.
 * (No plan9port a libplumb fala 9P via lib9pclient, que usa
 * ioproc da libthread; daí threadmain.)
 */
#include <u.h>
#include <libc.h>
#include <thread.h>
#include <plumb.h>

void
threadmain(int argc, char **argv)
{
	int fd;
	char *attr;
	Plumbmsg *m;

	if(argc != 2){
		fprint(2, "usage: plumbcat porta\n");
		threadexitsall("usage");
	}
	if((fd = plumbopen(argv[1], OREAD)) < 0)
		sysfatal("plumbopen %s: %r", argv[1]);
	while((m = plumbrecv(fd)) != nil){
		attr = plumbpackattr(m->attr);
		print("%s→%s %.*s %s\n", m->src, m->dst, m->ndata, m->data, attr);
		free(attr);
		plumbfree(m);
	}
	threadexitsall(nil);
}
