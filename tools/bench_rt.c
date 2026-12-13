// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* bench_rt.c — banc de la LATENCE MOTEUR de la console (à lancer à la main, cf. bench_rt.py).
 * Un fil épinglé (SCHED_FIFO si demandé) exécute le VRAI plan compilé (dsp_plan_run) à chaque échéance d'un bloc,
 * sur la même grille que tools/audio_rt.c : échéance du bloc k = t0 + k·B/fs (absolue, CLOCK_MONOTONIC), sommeil
 * clock_nanosleep TIMER_ABSTIME ; spin > 0 : HYBRIDE — sommeil jusqu'à spin µs avant l'échéance, puis boucle active
 * (le cœur est rendu au noyau entre les blocs : sans isolation au démarrage, une boucle active pure affamerait ses
 * tâches par cœur — RCU, ksoftirqd). Aucune lecture/écriture MXL : seul le
 * moteur (réveil + calcul) est mesuré, pas les entrées/sorties.
 * Par bloc : réveil = début − échéance ; calcul = fin − début ; total = fin − échéance. Un bloc dont le total dépasse
 * la période B/fs est « manqué » : la sortie ne pourrait pas suivre à une latence moteur de B. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <immintrin.h>
#include <unistd.h>

int dsp_plan_run(const void *ops_, int nops, float *pool, int64_t pool_floats, double *pool64, int64_t pool64_doubles,
                 int B, const uint64_t *flow_ptr, const int32_t *flow_rows, int nflows);

#define BR_BINS 5000              /* 2 µs par case : 0 à 10 ms, la dernière case prend tout le reste */
#define BR_BIN_NS 2000
#define BR_EVENTS 256             /* blocs anormaux (total > période/2) gardés, dans l'ordre */
#define MSR_SMI_COUNT 0x34        /* Intel : interruptions SMI (firmware) depuis le démarrage, par paquet */

typedef struct { double t_s, wake_us, comp_us; int64_t smi; } br_event_t;

typedef struct {
    uint64_t blocks, missed, late_half;
    double wake_max_us, comp_max_us, tot_max_us, comp_sum_us;
    int32_t rt_ok, affinity_ok, mlock_ok, nevents;
    int64_t smi_total, smi_in_blocks;      /* SMI pendant la mesure ; tombées PENDANT un calcul ou un réveil */
    uint32_t h_wake[BR_BINS], h_comp[BR_BINS], h_tot[BR_BINS];
    br_event_t ev[BR_EVENTS];
} br_res_t;

typedef struct {
    const void *tab; int nrows; float *pool; int64_t pn; double *pool64; int64_t p64n;
    int B, fs; const uint64_t *fp; const int32_t *fr; int nflows;
    int cpu, prio, spin; double seconds, warmup; br_res_t *res; int msr_fd;
} br_args_t;

int bench_rt_res_size(void) { return (int)sizeof(br_res_t); }

static inline int64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

static inline void bin(uint32_t *h, int64_t ns) {
    int64_t k = ns < 0 ? 0 : ns / BR_BIN_NS;
    h[k >= BR_BINS ? BR_BINS - 1 : k]++;
}

static inline int64_t smi(int fd) {          /* -1 : pas de lecture MSR (module msr absent, droits) */
    uint64_t v;
    return (fd >= 0 && pread(fd, &v, 8, MSR_SMI_COUNT) == 8) ? (int64_t)(v & 0xffffffff) : -1;
}

static void *run(void *p_) {
    br_args_t *a = p_;
    br_res_t *r = a->res;
    if (a->cpu >= 0) {
        cpu_set_t cs; CPU_ZERO(&cs); CPU_SET(a->cpu, &cs);
        r->affinity_ok = pthread_setaffinity_np(pthread_self(), sizeof cs, &cs) == 0;
    }
    if (a->prio > 0) {
        struct sched_param sp = { .sched_priority = a->prio };
        r->rt_ok = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp) == 0;
    }
    const int64_t num = (int64_t)a->B * 1000000000LL;      /* échéance k = t0 + k·num/fs, entiers : pas de dérive */
    const int64_t period = num / a->fs;
    const int64_t t0 = now_ns() + 20000000LL;
    const int64_t warm_blocks = (int64_t)(a->warmup * a->fs / a->B);
    const int64_t total_blocks = warm_blocks + (int64_t)(a->seconds * a->fs / a->B);
    int64_t smi0 = -1, smi_prev = smi(a->msr_fd);
    for (int64_t k = 0; k < total_blocks; k++) {
        const int64_t due = t0 + (k * num) / a->fs;
        const int64_t wake = due - (int64_t)a->spin * 1000;
        struct timespec ts = { .tv_sec = wake / 1000000000LL, .tv_nsec = wake % 1000000000LL };
        while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &ts, NULL) != 0) { }
        if (a->spin > 0)
            while (now_ns() < due) _mm_pause();
        const int64_t t1 = now_ns();
        dsp_plan_run(a->tab, a->nrows, a->pool, a->pn, a->pool64, a->p64n, a->B, a->fp, a->fr, a->nflows);
        const int64_t t2 = now_ns();
        const int64_t s = smi(a->msr_fd);          /* après le calcul : un SMI tombé depuis le bloc précédent */
        const int64_t ds = (s >= 0 && smi_prev >= 0) ? s - smi_prev : 0;
        smi_prev = s;
        if (k < warm_blocks) { smi0 = s; continue; }
        const int64_t w = t1 - due, c = t2 - t1, t = t2 - due;
        r->blocks++;
        if (t > period) r->missed++;
        if (w > period / 2) r->late_half++;
        if (w / 1e3 > r->wake_max_us) r->wake_max_us = w / 1e3;
        if (c / 1e3 > r->comp_max_us) r->comp_max_us = c / 1e3;
        if (t / 1e3 > r->tot_max_us) r->tot_max_us = t / 1e3;
        r->comp_sum_us += c / 1e3;
        if (ds > 0) r->smi_in_blocks += ds;
        if (t > period / 2 && r->nevents < BR_EVENTS)
            r->ev[r->nevents++] = (br_event_t){ (t1 - t0) / 1e9, w / 1e3, c / 1e3, ds };
        bin(r->h_wake, w); bin(r->h_comp, c); bin(r->h_tot, t);
    }
    r->smi_total = (smi0 >= 0 && smi_prev >= 0) ? smi_prev - smi0 : -1;
    return NULL;
}

/* Bloque jusqu'à la fin de la mesure (appel ctypes : le GIL est relâché). 0 = ok. */
int bench_rt_run(const void *tab, int nrows, float *pool, int64_t pn, double *pool64, int64_t p64n, int B, int fs,
                 const uint64_t *fp, const int32_t *fr, int nflows, int cpu, int prio, int spin,
                 double seconds, double warmup, int msr_fd, br_res_t *res) {
    memset(res, 0, sizeof *res);
    res->mlock_ok = mlockall(MCL_CURRENT | MCL_FUTURE) == 0;
    br_args_t a = { tab, nrows, pool, pn, pool64, p64n, B, fs, fp, fr, nflows, cpu, prio, spin, seconds, warmup, res, msr_fd };
    pthread_t th;
    if (pthread_create(&th, NULL, run, &a) != 0) return -1;
    pthread_join(th, NULL);
    return 0;
}
