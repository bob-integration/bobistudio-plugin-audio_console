// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* audio_rt.c — le fil audio de la console, en C (étape 5 de docs/chantiers/CONSOLE_FIL_AUDIO_C.md).
 * Contrat dans audio_rt.h. Ce fichier ne fait QUE brancher des briques testées séparément :
 *   dsp_plan_run (audio_plan.c), mxl_rt (lecture/écriture MXL gardées), talk_jitter (ordre web), rt_rings (écoute,
 *   clips vocaux, vu-mètres). Compilé avec -ffp-contract=off comme talk_jitter.c et rt_rings.c (aucun calcul
 *   flottant ici ne doit être fusionné : la fenêtre CPU et les µs d'ordonnancement suivent la formule de runtime.py).
 *
 * ══ TEMPS : la même grille que runtime.Console.step ══════════════════════════════════════════════════════════════
 * B = bloc, M = marge de lecture. r0 est ancré sur B au premier tour (r0 = ⌊index TAI / B⌋·B). Le bloc [r0, r0+B)
 * est lu quand l'horloge TAI atteint l'échéance = instant de l'index r0 + B + M (plafond : jamais avant
 * l'échantillon). Retard > REANCHOR (0,5 s) : réancrage au présent (compté). Retard > B/2 : bloc en retard (compté),
 * calculé sans attendre. Sinon on dort jusqu'à l'échéance. La sortie est estampillée r0 + B + M.
 * Les index sont calculés en 128 bits : un instant TAI × 48 000 déborde 64 bits (Python a des entiers sans borne).
 *
 * ══ PACER : la logique de mxl_io.Pacer, dans le même fil ═══════════════════════════════════════════════════════
 * Chaque bloc calculé est COPIÉ (flux publiés) dans une case du stock du plan, puis retenu ; chaque tranche de
 * chunk_size(B) échantillons est écrite (mxl_rt_put) quand l'index TAI courant atteint sa FIN : jamais un
 * échantillon avant son heure. Le fil dort jusqu'à min(prochaine tranche, échéance du bloc). File bornée à
 * AR_PACER_Q blocs (Python : illimitée) : au-delà, le plus ancien est jeté et compté (pacer_dropped) — ne se
 * produit que si le fil a pris plus de AR_PACER_Q blocs de retard sans réancrer.
 * Stock PAR PLAN (case = numéro de bloc du plan modulo AR_PACER_Q, file ≤ AR_PACER_Q) : un bloc retenu garde
 * son plan vivant ; `pacer_min_gen` dit à Python le plus vieux plan encore retenu.
 *
 * ══ BASCULE DE PLAN : pointeur atomique + ACCUSÉ ══════════════════════════════════════════════════════════════
 * Python publie (`pending` := plan, échange atomique : un plan en attente jamais pris lui est rendu). Au début de
 * chaque tour, AVANT de calculer l'échéance (comme runtime.step qui bascule avant de lire B et M), le fil échange
 * `pending` contre NULL, fait du plan pris son plan COURANT, puis seulement publie l'accusé (ack_gen, release).
 * Le fil ne touche un plan que par `cur` (et par les blocs retenus du pacer) : une fois l'accusé publié, l'ancien
 * plan n'est plus jamais lu par un bloc. Python ne le démonte qu'après ack_gen > gen ET pacer_min_gen > gen.
 *
 * ══ VU-MÈTRES ═══════════════════════════════════════════════════════════════════════════════════════════════
 * Toutes les meter_every blocs (même compte que runtime : blocs - meters_at >= N, N = round(0,1·fs/B)) le fil
 * RASSEMBLE les zones de mesure du plan (slots, compteurs, gains, états de corrélation) et les valeurs R128
 * momentanée et court terme (lecture par l'écrivain lui-même, 30 + 4 tranches de 100 ms ; SANS l'intégré, lu par le
 * fil de mise en forme — 0.4.177) dans `snap`, la publie (rt_meter_publish, seqlock), puis remet à zéro les mots
 * masqués : la relève et la remise à zéro sont faites par le SEUL écrivain, entre deux blocs. Python met en forme
 * l'instantané (Plan.meters(snap=…)) : mêmes valeurs que Plan.meters(reset=True) au même bloc.
 *
 * Le fil n'alloue rien, ne prend aucun verrou, n'appelle rien de Python. SCHED_FIFO si permis.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "audio_rt.h"
#include "rt_guard.h"

#include <errno.h>
#include <math.h>
#include <pthread.h>
#include <sched.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

/* dans audio_plan.c (même bibliothèque) */
int dsp_plan_run(const void *ops_, int nops, float *pool, int64_t pool_floats, double *pool64, int64_t pool64_doubles,
                 int B, const uint64_t *flow_ptr, const int32_t *flow_rows, int nflows);
void dsp_r128_read_owner(void *mem, double *out);

_Static_assert(sizeof(ar_stats_t) % 8 == 0, "stats : mots de 8 octets");

typedef struct {
    int64_t start;
    int32_t n, pos, chunk, pad;
    const float *data;
    const ar_plan_t *p;
} ar_entry_t;

struct audio_rt {
    mxl_rt_t *mx;
    talk_jitter_t *tj;
    ar_time_fn get_time;
    int sync_clock;
    ar_stats_t st;
    double wake[AR_SCHED_RING], done[AR_SCHED_RING];
    float *inbuf[AR_MAX_IN];
    int32_t inrows[AR_MAX_IN], inmax[AR_MAX_IN];
    rt_listen_t *listen[AR_MAX_LISTEN];          /* atomiques (écrits par Python, jamais libérés en marche) */
    rt_voice_t *voice[AR_MAX_VOICE];
    ar_plan_t *pending;                          /* atomique */
    ar_plan_t *cur;                              /* fil audio seul */
    uint64_t plan_blocks;                        /* blocs du plan courant (case du stock du pacer) */
    ar_entry_t q[AR_PACER_Q];
    int qhead, qcount;
    int64_t r0;
    int have_r0;
    uint64_t meters_at;
    double w0, w2;
    int64_t w1;
    float drain[4800];
    pthread_t th;
    int has_thread;
    int stop;                                    /* atomique */
    int prio;
    int64_t last_tai, last_mono;                 /* at the previous deadline check (late log: clock drift) */
    int64_t flush_ns, block_ns;                  /* pacer_flush time since the previous block, previous run_block */
};

#define LDR(x)    __atomic_load_n(&(x), __ATOMIC_RELAXED)
#define STR(x, v) __atomic_store_n(&(x), (v), __ATOMIC_RELAXED)

int audio_rt_abi_version(void) { return AUDIO_RT_ABI; }
size_t audio_rt_plan_size(void) { return sizeof(ar_plan_t); }
size_t audio_rt_stats_size(void) { return sizeof(ar_stats_t); }

static int64_t mono_ns(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000000000LL + t.tv_nsec;
}

/* mxl_io.Io.now_index / ns_of_index (plafond), en 128 bits */
static int64_t index_of_ns(int64_t ns, int fs) { return (int64_t)(((__int128)ns * fs) / 1000000000); }
static int64_t ns_of_index(int64_t i, int fs)
{
    __int128 a = (__int128)i * 1000000000;
    return (int64_t)((a + fs - 1) / fs);
}

audio_rt_t *audio_rt_create(mxl_rt_t *mx, talk_jitter_t *tj, ar_time_fn get_time, int sync_clock)
{
    if (!get_time) return NULL;
    audio_rt_t *rt = calloc(1, sizeof *rt);
    if (!rt) return NULL;
    rt->mx = mx;
    rt->tj = tj;
    rt->get_time = get_time;
    rt->sync_clock = sync_clock;
    rt->st.r0 = -1;
    return rt;
}

void audio_rt_destroy(audio_rt_t *rt)
{
    if (!rt) return;
    if (rt->has_thread) audio_rt_stop(rt);
    free(rt);
}

const ar_stats_t *audio_rt_stats(const audio_rt_t *rt) { return rt ? &rt->st : NULL; }
const double *audio_rt_sched(const audio_rt_t *rt, int which) { return !rt ? NULL : which ? rt->done : rt->wake; }

int audio_rt_set_in_buffer(audio_rt_t *rt, int slot, float *buf, int rows, int max_n)
{
    if (!rt || slot < 0 || slot >= AR_MAX_IN || (buf && (rows < 1 || max_n < 1))) return AR_E_ARG;
    /* écrit pendant que la case mxl_rt n'est PAS active (Python : avant mxl_rt_reg_in) : le fil ne lit le tampon
     * que pour une case OK ; la publication de l'état OK par mxl_rt (release) ordonne ces écritures avant. */
    STR(rt->inrows[slot], rows);
    STR(rt->inmax[slot], max_n);
    __atomic_store_n(&rt->inbuf[slot], buf, __ATOMIC_RELEASE);
    return AR_OK;
}

void audio_rt_set_listen(audio_rt_t *rt, int slot, rt_listen_t *h)
{
    if (rt && slot >= 0 && slot < AR_MAX_LISTEN) __atomic_store_n(&rt->listen[slot], h, __ATOMIC_RELEASE);
}

void audio_rt_set_voice(audio_rt_t *rt, int slot, rt_voice_t *v)
{
    if (rt && slot >= 0 && slot < AR_MAX_VOICE) __atomic_store_n(&rt->voice[slot], v, __ATOMIC_RELEASE);
}

ar_plan_t *audio_rt_publish(audio_rt_t *rt, ar_plan_t *p)
{
    return rt ? __atomic_exchange_n(&rt->pending, p, __ATOMIC_ACQ_REL) : NULL;
}

uint64_t audio_rt_acked(const audio_rt_t *rt) { return rt ? __atomic_load_n(&rt->st.ack_gen, __ATOMIC_ACQUIRE) : 0; }

/* ------------------------------------------------------------------ pacer */
static void pacer_publish(audio_rt_t *rt)
{
    uint64_t pend = 0, mg = rt->cur ? rt->cur->gen : 0;
    for (int i = 0; i < rt->qcount; i++) {
        const ar_entry_t *e = &rt->q[(rt->qhead + i) % AR_PACER_Q];
        pend += (uint64_t)(e->n - e->pos);
        if (e->p->gen < mg) mg = e->p->gen;
    }
    STR(rt->st.pacer_pending, pend);
    __atomic_store_n(&rt->st.pacer_min_gen, mg, __ATOMIC_RELEASE);
}

static int pacer_next_due(const audio_rt_t *rt, int64_t *due)
{
    if (!rt->qcount) return 0;
    const ar_entry_t *e = &rt->q[rt->qhead];
    int k = e->chunk < e->n - e->pos ? e->chunk : e->n - e->pos;
    *due = ns_of_index(e->start + e->pos + k, e->p->fs);
    return 1;
}

static int pacer_flush(audio_rt_t *rt, int64_t now_ns)
{
    int done = 0;
    while (rt->qcount) {
        ar_entry_t *e = &rt->q[rt->qhead];
        const ar_plan_t *p = e->p;
        int64_t now_idx = index_of_ns(now_ns, p->fs);
        int k = e->chunk < e->n - e->pos ? e->chunk : e->n - e->pos;
        if (e->start + e->pos + k > now_idx) break;               /* jamais un échantillon avant son heure */
        int64_t s = e->start + e->pos;
        const float *d = e->data;
        for (int o = 0; o < p->nout; o++) {
            if (rt->mx) mxl_rt_put(rt->mx, p->out_slot[o], (uint64_t)s, (uint64_t)now_ns, d + e->pos, p->out_nch[o],
                                   (size_t)p->B, (size_t)k);
            d += (size_t)p->out_nch[o] * p->B;
        }
        e->pos += k;
        if (e->pos >= e->n) { rt->qhead = (rt->qhead + 1) % AR_PACER_Q; rt->qcount--; }
        STR(rt->st.pacer_chunks, rt->st.pacer_chunks + 1);
        done++;
    }
    pacer_publish(rt);
    return done;
}

static void pacer_push(audio_rt_t *rt, const ar_plan_t *p, int64_t start)
{
    if (p->nout <= 0 || !p->pacer_store) return;
    if (rt->qcount == AR_PACER_Q) {                                 /* plein : le plus ancien part, compté */
        rt->qhead = (rt->qhead + 1) % AR_PACER_Q;
        rt->qcount--;
        STR(rt->st.pacer_dropped, rt->st.pacer_dropped + 1);
    }
    float *dst = p->pacer_store + (size_t)(rt->plan_blocks % AR_PACER_Q) * (size_t)p->out_floats;
    float *d = dst;
    for (int o = 0; o < p->nout; o++) {
        size_t nf = (size_t)p->out_nch[o] * p->B;
        memcpy(d, (const float *)(uintptr_t)p->out_ptr[o], nf * sizeof(float));
        d += nf;
    }
    ar_entry_t *e = &rt->q[(rt->qhead + rt->qcount) % AR_PACER_Q];
    e->start = start;
    e->n = p->B;
    e->pos = 0;
    e->chunk = p->chunk > 0 ? p->chunk : p->B;
    e->data = dst;
    e->p = p;
    rt->qcount++;
    pacer_publish(rt);
}

/* ------------------------------------------------------------------ bascule */
static void take_plan(audio_rt_t *rt)
{
    ar_plan_t *p = __atomic_exchange_n(&rt->pending, NULL, __ATOMIC_ACQ_REL);
    if (!p) return;
    rt->cur = p;                                                    /* d'abord le plan courant ... */
    rt->plan_blocks = 0;
    STR(rt->st.swaps, rt->st.swaps + 1);
    __atomic_store_n(&rt->st.ack_gen, p->gen, __ATOMIC_RELEASE);     /* ... puis l'accusé */
    pacer_publish(rt);
}

/* ------------------------------------------------------------------ vu-mètres */
static void meters_collect(audio_rt_t *rt, const ar_plan_t *p)
{
    if (!p->meter || !p->snap) return;
    int off = 0;
    for (int s = 0; s < p->nseg; s++) {
        memcpy(p->snap + off, (const void *)(uintptr_t)p->seg_ptr[s], (size_t)p->seg_n[s] * 8);
        off += p->seg_n[s];
    }
    for (int r = 0; r < p->nr128; r++, off += 6) dsp_r128_read_owner((void *)(uintptr_t)p->r128_mem[r], p->snap + off);
    rt_meter_publish(p->meter, p->snap);
    for (int s = 0; s < p->nseg; s++) {
        uint64_t *w = (uint64_t *)(uintptr_t)p->seg_ptr[s], m = p->seg_mask[s];
        for (int i = 0; i < p->seg_n[s] && i < 64; i++)
            if ((m >> i) & 1u) w[i] = 0;                            /* 0.0 en double, 0 en int64 */
    }
    STR(rt->st.meter_pubs, rt->st.meter_pubs + 1);
}

/* ------------------------------------------------------------------ « au fil de l'eau » (2026-11-07)
 * Un flux d'un groupe « au fil de l'eau » n'est pas calé sur l'horloge de la console : on le lit derrière SA tête
 * d'écriture. AVANT la lecture : si [r0 − délai, + B) n'est pas encore écrit, le délai MONTE d'un coup jusqu'à couvrir
 * la tête + la garde (on lit ce qui est arrivé, jamais à sec). Sinon on retient l'avance la plus faible de la fenêtre.
 * APRÈS la lecture : fenêtre de AR_FOLLOW_WIN_NS écoulée et avance toujours > 2 gardes → le délai REDESCEND à « garde
 * derrière la tête », mais seulement si le bloc lu est silencieux (sauter des échantillons de silence ne s'entend
 * pas) ; sinon on attend le prochain bloc silencieux. Règle copiée dans runtime.Follow (boucle Python). */
static int64_t follow_round_up(int64_t n) { return (n + AR_FOLLOW_STEP - 1) / AR_FOLLOW_STEP * AR_FOLLOW_STEP; }

static int64_t follow_before(audio_rt_t *rt, ar_plan_t *p, int64_t *fw, int k)
{
    int64_t d = fw[0];
    int64_t head = mxl_rt_in_head(rt->mx, k);
    if (head < 0) return d;
    int64_t slack = head - (rt->r0 - d + p->B);               /* échantillons écrits au-delà de la fin du bloc à lire */
    if (slack < 0) {
        int64_t nd = follow_round_up(d - slack + AR_FOLLOW_GUARD);
        if (nd > AR_FOLLOW_MAX) nd = AR_FOLLOW_MAX;
        if (nd != d) {
            __atomic_store_n(&fw[0], nd, __ATOMIC_RELAXED);
            __atomic_store_n(&fw[3], fw[3] + 1, __ATOMIC_RELAXED);
        }
        fw[1] = INT64_MAX;                                      /* la fenêtre repart du nouveau délai */
        fw[2] = 0;
        return nd;
    }
    if (slack < fw[1]) fw[1] = slack;
    fw[2]++;
    return d;
}

static void follow_after(ar_plan_t *p, int64_t *fw, const float *buf, int rows, int B)
{
    int64_t win_blocks = AR_FOLLOW_WIN_NS * p->fs / 1000000000LL / B;
    if (fw[2] < (win_blocks > 0 ? win_blocks : 1)) return;
    int64_t extra = fw[1] - AR_FOLLOW_GUARD;                    /* avance au-delà de la garde, sur toute la fenêtre */
    if (fw[1] == INT64_MAX || extra < AR_FOLLOW_GUARD) { fw[1] = INT64_MAX; fw[2] = 0; return; }
    if (!buf || rows < 1) return;                               /* rien lu : on attendra un bloc lu et silencieux */
    float pk = 0.0f;
    for (int i = 0; i < rows * B; i++) { float a = fabsf(buf[i]); if (a > pk) pk = a; }
    if (pk >= AR_FOLLOW_QUIET) return;                          /* fenêtre close, mais on ne saute pas dans le son */
    int64_t d = fw[0], nd = d - extra / AR_FOLLOW_STEP * AR_FOLLOW_STEP;
    if (nd < 0) nd = 0;
    if (nd != d) {
        __atomic_store_n(&fw[0], nd, __ATOMIC_RELAXED);
        __atomic_store_n(&fw[3], fw[3] + 1, __ATOMIC_RELAXED);
    }
    fw[1] = INT64_MAX;
    fw[2] = 0;
}

/* ------------------------------------------------------------------ un bloc */
static void run_block(audio_rt_t *rt, ar_plan_t *p, int64_t now_ns, int64_t due, int64_t talk_ns)
{
    STR(rt->st.phase, 1u);
    int64_t t0 = mono_ns();
    int64_t wake_ns = now_ns - due;
    const int B = p->B;
    for (int v = 0; v < AR_MAX_VOICE; v++) {                        /* accuse les remplacements de clips, même non lus */
        rt_voice_t *vo = __atomic_load_n(&rt->voice[v], __ATOMIC_ACQUIRE);
        if (vo) rt_voice_poll(vo);
    }
    for (int f = 0; f < p->nflows; f++) {
        int k = p->flow_kind[f];
        float *o = p->special + (size_t)f * B;
        p->fp[f] = 0;
        p->fr[f] = 0;
        if (k >= 0) {
            float *buf = k < AR_MAX_IN ? __atomic_load_n(&rt->inbuf[k], __ATOMIC_ACQUIRE) : NULL;
            if (rt->mx && buf && B <= LDR(rt->inmax[k])) {
                int64_t *fw = p->follow ? p->follow + (size_t)f * AR_FOLLOW_W : NULL;
                int follow = fw && __atomic_load_n(&fw[0], __ATOMIC_RELAXED) >= 0;
                int64_t dl = follow ? follow_before(rt, p, fw, k) : (p->flow_delay ? p->flow_delay[f] : 0);
                int rc = rt->r0 >= dl ? mxl_rt_read_in(rt->mx, k, (uint64_t)(rt->r0 - dl), (size_t)B, (uint64_t)now_ns, buf,
                                                       LDR(rt->inrows[k])) : 0;
                if (rc > 0) { p->fp[f] = (uint64_t)(uintptr_t)buf; p->fr[f] = rc; }
                if (follow) follow_after(p, fw, rc > 0 ? buf : NULL, rc, B);
            }
        } else if (k == AR_FLOW_WEB) {
            if (rt->tj) talk_jitter_pull(rt->tj, o, B, talk_ns);
            else memset(o, 0, (size_t)B * sizeof(float));
            p->fp[f] = (uint64_t)(uintptr_t)o;
            p->fr[f] = 1;
        } else if (k == AR_FLOW_VOICE) {
            int a = p->flow_arg[f];
            rt_voice_t *vo = (a >= 0 && a < AR_MAX_VOICE) ? __atomic_load_n(&rt->voice[a], __ATOMIC_ACQUIRE) : NULL;
            const double *prm = p->voice_prm + 2 * f;
            if (vo && prm[0] != 0.0 && rt_voice_block(vo, o, B, prm[1])) { p->fp[f] = (uint64_t)(uintptr_t)o; p->fr[f] = 1; }
        }
    }
    if (p->talk_drain && rt->tj && B <= 4800) talk_jitter_pull(rt->tj, rt->drain, B, talk_ns);
    int rc = dsp_plan_run(p->table, p->nrows, p->pool, p->pool_n, p->pool64, p->pool64_n, B, p->fp, p->fr, p->nflows);
    if (rc) { STR(rt->st.errors, rt->st.errors + 1); STR(rt->st.last_rc, (int64_t)rc); }
    for (int l = 0; l < p->nlisten; l++) {
        int s = p->listen_slot[l];
        rt_listen_t *h = (s >= 0 && s < AR_MAX_LISTEN) ? __atomic_load_n(&rt->listen[s], __ATOMIC_ACQUIRE) : NULL;
        if (h) rt_listen_push(h, (const float *)(uintptr_t)p->listen_ptr[l], p->listen_nch[l], B);
    }
    pacer_push(rt, p, rt->r0 + B + p->margin);
    rt->plan_blocks++;
    int64_t dt = mono_ns() - t0;
    uint64_t n = rt->st.sched_n, k = n % AR_SCHED_RING;
    rt->wake[k] = (double)(wake_ns > 0 ? wake_ns : 0) / 1000.0;
    rt->done[k] = (double)wake_ns / 1000.0 + (double)dt / 1000.0;
    __atomic_store_n(&rt->st.sched_n, n + 1, __ATOMIC_RELEASE);
    rt->r0 += B;
    STR(rt->st.r0, rt->r0);
    uint64_t blocks = rt->st.blocks + 1;
    STR(rt->st.blocks, blocks);
    double dts = (double)dt / 1e9;                                   /* fenêtre CPU : formule de runtime.step */
    rt->w0 += dts;
    rt->w1 += 1;
    if (dts > rt->w2) rt->w2 = dts;
    long win = lrint(nearbyint((double)p->fs / B));                  /* round() de Python : au plus proche pair */
    if (rt->w1 >= (win > 1 ? win : 1)) {
        double dur = (double)B / p->fs;
        double v[3] = {rt->w0 / ((double)rt->w1 * dur), rt->w2 / dur, 1000.0 * rt->w0 / (double)rt->w1};
        __atomic_store(&rt->st.cpu_load, &v[0], __ATOMIC_RELAXED);
        __atomic_store(&rt->st.cpu_load_max, &v[1], __ATOMIC_RELAXED);
        __atomic_store(&rt->st.compute_ms, &v[2], __ATOMIC_RELAXED);
        rt->w0 = rt->w2 = 0.0;
        rt->w1 = 0;
    }
    int every = p->meter_every > 1 ? p->meter_every : 1;
    if (blocks - rt->meters_at >= (uint64_t)every) {
        rt->meters_at = blocks;
        meters_collect(rt, p);
    }
    STR(rt->st.phase, 0u);
}

static void anchor(audio_rt_t *rt, int64_t now_ns, const ar_plan_t *p)
{
    rt->r0 = index_of_ns(now_ns, p->fs) / p->B * p->B;              /* grille TAI alignée sur B */
    rt->have_r0 = 1;
    STR(rt->st.r0, rt->r0);
}

/* Retard, réancrage, bloc en retard : runtime.step mot pour mot. Rend 1 s'il faut dormir jusqu'à *due. */
static int schedule(audio_rt_t *rt, const ar_plan_t *p, int64_t now, int64_t *due)
{
    *due = ns_of_index(rt->r0 + p->B + p->margin, p->fs);
    int64_t lag = now - *due;
    if (lag > AR_REANCHOR_NS) {
        STR(rt->st.reanchors, rt->st.reanchors + 1);
        anchor(rt, now, p);
        *due = ns_of_index(rt->r0 + p->B + p->margin, p->fs);
        lag = now - *due;
    }
    STR(rt->st.due_tai, *due);
    if (lag > 0) {
        if ((double)lag > (double)p->B * 1e9 / p->fs / 2) STR(rt->st.late_blocks, rt->st.late_blocks + 1);
        return 0;
    }
    return 1;
}

int audio_rt_pacer_flush(audio_rt_t *rt, int64_t now_ns)
{
    if (!rt || __atomic_load_n(&rt->has_thread, __ATOMIC_ACQUIRE)) return AR_E_RUNNING;
    return pacer_flush(rt, now_ns);
}

int audio_rt_step_once(audio_rt_t *rt, int64_t now_ns)
{
    if (!rt) return AR_E_ARG;
    if (__atomic_load_n(&rt->has_thread, __ATOMIC_ACQUIRE)) return AR_E_RUNNING;
    pacer_flush(rt, now_ns);
    take_plan(rt);
    ar_plan_t *p = rt->cur;
    if (!p) return AR_E_NOPLAN;
    if (!rt->have_r0) anchor(rt, now_ns, p);
    int64_t due;
    schedule(rt, p, now_ns, &due);
    int64_t eff = now_ns > due ? now_ns : due;                      /* « dormi » jusqu'à l'échéance */
    run_block(rt, p, eff, due, rt->sync_clock ? eff : mono_ns());
    pacer_flush(rt, eff);
    STR(rt->st.steps, rt->st.steps + 1);
    return AR_OK;
}

/* ------------------------------------------------------------------ fil réel */
static int stopping(audio_rt_t *rt) { return __atomic_load_n(&rt->stop, __ATOMIC_ACQUIRE); }

/* Dort jusqu'à l'instant TAI t (horloge de libmxl), par tranches d'au plus 20 ms : l'arrêt reste réactif, et le
 * reste est recalculé depuis l'horloge à chaque réveil (pas de dérive). */
static void sleep_until_tai(audio_rt_t *rt, int64_t t)
{
    for (;;) {
        if (stopping(rt)) return;
        int64_t d = t - (int64_t)rt->get_time();
        if (d <= 0) return;
        if (d > 20000000) d = 20000000;
        struct timespec ts = {d / 1000000000LL, d % 1000000000LL};
        clock_nanosleep(CLOCK_MONOTONIC, 0, &ts, NULL);
    }
}

/* One late block into the log (writer: the audio thread only; Python reads it relaxed, newest by late_seq). */
static void late_note(audio_rt_t *rt, int64_t tai, int64_t lag, int64_t mono)
{
    uint64_t seq = LDR(rt->st.late_seq);
    int64_t *e = rt->st.late_ev[seq % AR_LATE_RING];
    int64_t drift = rt->last_mono ? (tai - rt->last_tai) - (mono - rt->last_mono) : 0;
    STR(e[0], tai); STR(e[1], lag); STR(e[2], rt->flush_ns); STR(e[3], rt->block_ns); STR(e[4], drift); STR(e[5], mono);
    __atomic_store_n(&rt->st.late_seq, seq + 1, __ATOMIC_RELEASE);
}

static void *thread_main(void *arg)
{
    audio_rt_t *rt = arg;
    if (rt->prio > 0) {
        struct sched_param sp;
        memset(&sp, 0, sizeof sp);
        sp.sched_priority = rt->prio;
        int e = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
        STR(rt->st.rt_ok, e == 0 ? 1 : 0);
        STR(rt->st.rt_err, e);
    }
    __atomic_store_n(&rt->st.running, 1u, __ATOMIC_RELEASE);
    while (!stopping(rt)) {
        take_plan(rt);
        ar_plan_t *p = rt->cur;
        if (!p) {
            struct timespec ts = {0, 1000000};
            nanosleep(&ts, NULL);
            continue;
        }
        if (!rt->have_r0) anchor(rt, (int64_t)rt->get_time(), p);
        int64_t due = ns_of_index(rt->r0 + p->B + p->margin, p->fs), d;
        /* Tranches échues avant le bloc, CELLE QUI FINIT À L'ÉCHÉANCE COMPRISE (<=, 2026-10-18) : avec « < », la
         * dernière tranche du bloc précédent attendait le calcul du bloc suivant — mesuré au banc : sorties écrites
         * jusqu'à 48 + 56 échantillons après leur instant, retard que la marge de lecture d'une console AVAL paie. */
        while (pacer_next_due(rt, &d) && d <= due && !stopping(rt)) {
            sleep_until_tai(rt, d);
            int64_t f0 = mono_ns();
            pacer_flush(rt, (int64_t)rt->get_time());
            rt->flush_ns += mono_ns() - f0;
        }
        if (stopping(rt)) break;
        int64_t now_tai = (int64_t)rt->get_time(), now_mono = mono_ns();
        uint64_t late0 = LDR(rt->st.late_blocks);
        if (schedule(rt, p, now_tai, &due)) sleep_until_tai(rt, due);
        if (LDR(rt->st.late_blocks) != late0) late_note(rt, now_tai, now_tai - due, now_mono);
        rt->last_tai = now_tai;
        rt->last_mono = now_mono;
        if (stopping(rt)) break;
        int64_t b0 = mono_ns();
        run_block(rt, p, (int64_t)rt->get_time(), due, rt->sync_clock ? (int64_t)rt->get_time() : mono_ns());
        rt->block_ns = mono_ns() - b0;
        int64_t f1 = mono_ns();
        pacer_flush(rt, (int64_t)rt->get_time());
        rt->flush_ns = mono_ns() - f1;
        STR(rt->st.steps, rt->st.steps + 1);
    }
    __atomic_store_n(&rt->st.running, 0u, __ATOMIC_RELEASE);
    return NULL;
}

int audio_rt_start(audio_rt_t *rt, int prio)
{
    if (!rt) return AR_E_ARG;
    if (__atomic_load_n(&rt->has_thread, __ATOMIC_ACQUIRE)) return AR_E_RUNNING;
    if (rt_guard_install() != 0) return AR_E_GUARD;                 /* déplacée (1) ou sigaction refusé (-1) */
    if (!__atomic_load_n(&rt->pending, __ATOMIC_ACQUIRE) && !rt->cur) return AR_E_NOPLAN;
    rt->prio = prio;
    STR(rt->st.rt_requested, prio);
    STR(rt->st.rt_ok, 0);
    STR(rt->st.rt_err, 0);
    __atomic_store_n(&rt->stop, 0, __ATOMIC_RELEASE);
    if (pthread_create(&rt->th, NULL, thread_main, rt) != 0) return AR_E_THREAD;
    __atomic_store_n(&rt->has_thread, 1, __ATOMIC_RELEASE);
    return AR_OK;
}

int audio_rt_stop(audio_rt_t *rt)
{
    if (!rt) return AR_E_ARG;
    if (!__atomic_load_n(&rt->has_thread, __ATOMIC_ACQUIRE)) return AR_E_STOPPED;
    __atomic_store_n(&rt->stop, 1, __ATOMIC_RELEASE);
    pthread_join(rt->th, NULL);
    __atomic_store_n(&rt->has_thread, 0, __ATOMIC_RELEASE);
    return AR_OK;
}
