// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/*
 * rt_guard.h — copie protégée depuis une mémoire mappée, pour un fil temps réel (C pur).
 *
 * POURQUOI. Un flux MXL est un fichier mmap'é dans /dev/shm. Quand son producteur le recrée
 * (ftruncate à 0 puis réécriture, ou remplacement), toute page de l'ancien mapping située au-delà de
 * la nouvelle taille lève SIGBUS à l'accès. Python l'interceptait et rouvrait ; dans un fil C, un
 * SIGBUS non traité tue le processus entier — donc le conteneur.
 *
 * MÉCANISME. `rt_guarded_copy(dst, src, n)` arme un `sigjmp_buf` PROPRE AU FIL (`__thread`), copie, puis
 * le désarme. Un gestionnaire SIGBUS/SIGSEGV unique (installé une fois par `rt_guard_install`) saute
 * (`siglongjmp`) vers l'armement SI ET SEULEMENT SI le fil fautif est dans une copie protégée.
 * Retour : 0 = copie complète ; -1 = faute pendant la copie (destination PARTIELLE : à jeter, ne jamais
 * la publier) ; -2 = garde non installée ou déplacée (rien n'a été copié : échec explicite, pas silencieux).
 *
 * HORS COPIE PROTÉGÉE, le gestionnaire ne mange RIEN : il chaîne vers le gestionnaire précédent, ou
 * (SIG_DFL / SIG_IGN) remet SIG_DFL et rend la main — l'instruction fautive se rejoue et le noyau tue
 * le processus avec le vrai signal. (SIG_IGN sur une faute matérielle bouclerait à l'infini : traité
 * comme SIG_DFL.)
 *
 * SANS MASQUE SYSTÈME. Le gestionnaire est installé avec SA_NODEFER et un `sa_mask` vide : le signal n'est
 * jamais bloqué pendant le gestionnaire, donc `sigsetjmp(…, 0)` suffit — aucun appel `sigprocmask` par
 * copie (utile en temps réel). Ne pas ajouter de signaux à `sa_mask` sans repasser à `sigsetjmp(…, 1)`.
 *
 * CHEMIN DU SIGNAL : lecture d'une variable de fil, `siglongjmp`, `sigaction`, appel du gestionnaire
 * précédent. Ni allocation, ni verrou, ni stdio. La variable de fil est en modèle « initial-exec » :
 * pas de __tls_get_addr paresseux (qui peut allouer) dans le gestionnaire, même depuis un .so dlopen'é
 * (ctypes). Le compteur est touché avant l'armement, donc déjà matérialisé.
 *
 * COHABITATION AVEC PYTHON (le processus est un interpréteur). `signal.signal(SIGBUS, …)` et
 * `faulthandler.enable()` installent chacun un gestionnaire C de processus. Nous le CHAÎNONS : à
 * l'installation on mémorise l'existant et on l'appelle pour toute faute hors garde. CONSÉQUENCE SUR
 * L'ORDRE : installer la garde APRÈS faulthandler.enable()/signal.signal. Si Python s'installe après
 * nous, il prend la première place : faulthandler imprimerait une trace puis tuerait le processus à
 * la première faute gardée. `rt_guard_install()` rappelé ensuite ne ré-empile PAS (boucle de chaînage
 * garantie avec faulthandler, qui restaure « son précédent » = nous) : il renvoie 1 = « déplacée » et la
 * garde est inopérante — l'appelant DOIT le vérifier au démarrage de son fil (hors RT) et refuser de
 * démarrer, jamais continuer sans garde. `rt_guarded_copy` renvoie -2 seulement si l'installation n'a
 * jamais eu lieu.
 * Le gestionnaire Python de `signal.signal`, lui, ne fait que lever un drapeau et rend la main : sur
 * une vraie faute matérielle hors garde l'instruction se rejoue sans fin — comportement antérieur
 * inchangé, nous n'y touchons pas.
 *
 * APPEL GARDÉ (2026-10-17). `rt_guarded_call(fn, ctx, &ret)` exécute `fn(ctx)` sous la même garde. Mesuré
 * au banc contre la vraie libmxl 1.1.0 : quand le fichier d'un flux est tronqué sous le lecteur, la faute arrive
 * DANS mxlFlowReaderGetSamplesNonBlocking (lecture de la tête d'anneau dans la mémoire mappée), pas dans notre
 * copie — le processus mourait. On ne sort par saut QUE d'une fonction qui ne tient ni verrou ni ressource dont
 * l'abandon bloquerait la suite : vérifié pour la lecture non bloquante de libmxl 1.1.0
 * (PosixContinuousFlowReader::getSamplesImpl : aucun verrou, aucune allocation ; seul le cas « trop tôt »
 * construit un chemin pour comparer l'inode — au pire une petite fuite, jamais un verrou tenu). Après une faute,
 * l'objet touché (le lecteur) est ABANDONNÉ : ne plus jamais l'appeler.
 *
 * LIMITES. (1) Ne protège que nos copies et les appels passés par rt_guarded_call ; toute autre lecture de la
 * mémoire mappée n'est pas gardée. (2) Une faute pendant la copie laisse `dst` partiel. (3) Pas de protection contre un
 * débordement de pile (pas d'alt-stack posée ici ; SA_ONSTACK la prend si le fil en a une).
 * (4) Le fil doit rester dans le MÊME fil entre armement et saut (garanti : variable de fil).
 *
 * USAGE : dans UNE unité de compilation, `#define RT_GUARD_IMPLEMENTATION` avant l'include ; ailleurs,
 * include simple. Compilation propre sous -Wall -Wextra -Werror.
 */
#ifndef RT_GUARD_H
#define RT_GUARD_H

#include <stddef.h>

/* 0 = installée ; 1 = déjà installée mais DÉPLACÉE par un tiers (garde inopérante) ; -1 = erreur sigaction. */
int rt_guard_install(void);
/* 0 = copiée ; -1 = faute (dst partiel) ; -2 = garde non installée. */
int rt_guarded_copy(void *dst, const void *src, size_t n);
/* 0 = fn exécutée, son code dans *ret ; -1 = faute pendant fn (son état est abandonné) ; -2 = garde non installée. */
int rt_guarded_call(int (*fn)(void *), void *ctx, int *ret);
/* Fautes interceptées par CE fil depuis sa première copie. */
unsigned long rt_guard_thread_faults(void);

#endif /* RT_GUARD_H */

#ifdef RT_GUARD_IMPLEMENTATION
#ifndef RT_GUARD_IMPLEMENTATION_DONE
#define RT_GUARD_IMPLEMENTATION_DONE

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <string.h>

#define RT_TLS __thread __attribute__((tls_model("initial-exec")))

static RT_TLS sigjmp_buf *volatile rt_guard_armed;     /* non NULL = ce fil est dans une copie protégée */
static RT_TLS unsigned long rt_guard_faults;

static struct sigaction rt_guard_prev_bus, rt_guard_prev_segv;
static volatile int rt_guard_ready;
static pthread_mutex_t rt_guard_lock = PTHREAD_MUTEX_INITIALIZER;

static void rt_guard_chain(int sig, siginfo_t *info, void *ctx)
{
    const struct sigaction *prev = (sig == SIGBUS) ? &rt_guard_prev_bus : &rt_guard_prev_segv;
    if (prev->sa_flags & SA_SIGINFO) {
        if (prev->sa_sigaction) { prev->sa_sigaction(sig, info, ctx); return; }
    } else if (prev->sa_handler != SIG_DFL && prev->sa_handler != SIG_IGN) {
        prev->sa_handler(sig);
        return;
    }
    /* SIG_DFL (ou SIG_IGN, inadmissible sur une faute matérielle) : le vrai signal tuera le processus
     * au rejeu de l'instruction fautive. */
    struct sigaction dfl;
    memset(&dfl, 0, sizeof dfl);
    dfl.sa_handler = SIG_DFL;
    sigemptyset(&dfl.sa_mask);
    sigaction(sig, &dfl, NULL);
}

static void rt_guard_handler(int sig, siginfo_t *info, void *ctx)
{
    sigjmp_buf *jb = rt_guard_armed;
    if (jb) {
        rt_guard_armed = NULL;
        siglongjmp(*jb, 1);
    }
    rt_guard_chain(sig, info, ctx);
}

int rt_guard_install(void)
{
    int rc = 0;
    pthread_mutex_lock(&rt_guard_lock);
    struct sigaction cur;
    if (sigaction(SIGBUS, NULL, &cur) != 0) { rc = -1; goto out; }
    if (rt_guard_ready) {
        rc = ((cur.sa_flags & SA_SIGINFO) && cur.sa_sigaction == rt_guard_handler) ? 0 : 1;
        goto out;
    }
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_sigaction = rt_guard_handler;
    sa.sa_flags = SA_SIGINFO | SA_NODEFER | SA_ONSTACK;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGBUS, &sa, &rt_guard_prev_bus) != 0) { rc = -1; goto out; }
    if (sigaction(SIGSEGV, &sa, &rt_guard_prev_segv) != 0) {
        sigaction(SIGBUS, &rt_guard_prev_bus, NULL);
        rc = -1;
        goto out;
    }
    rt_guard_ready = 1;
out:
    pthread_mutex_unlock(&rt_guard_lock);
    return rc;
}

int rt_guarded_copy(void *dst, const void *src, size_t n)
{
    if (!rt_guard_ready) return -2;
    sigjmp_buf jb;
    rt_guard_faults += 0;                 /* matérialise la variable de fil avant tout signal */
    if (sigsetjmp(jb, 0) != 0) {
        rt_guard_armed = NULL;
        rt_guard_faults++;
        return -1;
    }
    rt_guard_armed = &jb;
    __asm__ __volatile__("" ::: "memory"); /* le compilateur ne remonte pas la copie avant l'armement */
    memcpy(dst, src, n);
    __asm__ __volatile__("" ::: "memory");
    rt_guard_armed = NULL;
    return 0;
}

int rt_guarded_call(int (*fn)(void *), void *ctx, int *ret)
{
    if (!rt_guard_ready) return -2;
    sigjmp_buf jb;
    rt_guard_faults += 0;
    if (sigsetjmp(jb, 0) != 0) {
        rt_guard_armed = NULL;
        rt_guard_faults++;
        return -1;
    }
    rt_guard_armed = &jb;
    __asm__ __volatile__("" ::: "memory");
    int r = fn(ctx);
    __asm__ __volatile__("" ::: "memory");
    rt_guard_armed = NULL;
    if (ret) *ret = r;
    return 0;
}

unsigned long rt_guard_thread_faults(void) { return rt_guard_faults; }

#endif
#endif /* RT_GUARD_IMPLEMENTATION */
