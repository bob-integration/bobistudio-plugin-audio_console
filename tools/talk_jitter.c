// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* talk_jitter.c — tampon de gigue de l'ordre web (port de `TalkJitter`, src/mxl_io.py), au comportement
 * IDENTIQUE : mêmes règles, mêmes constantes, sorties égales au bit (float32) et mêmes compteurs.
 * C11, atomiques stdatomic. Autonome (inclusible plus tard dans le noyau comme audio_plan.c). Compilé
 * sans -ffast-math et SANS contraction FMA : le fondu enchaîné doit arrondir comme numpy (-ffp-contract=off).
 *
 * ── CONCURRENCE : un écrivain, un lecteur ────────────────────────────────────────────────────────────
 * Le Python tenait un verrou, et put() (fil HTTP) comme pull() (fil audio) y modifiaient le MÊME état :
 * dictionnaire de paquets, séquence attendue, `_clear()` (sur silence trop long ou saut de séquence,
 * déclenché DEPUIS put), départ de la lecture. Un verrou n'a pas sa place dans le fil audio, et un
 * état partagé sans verrou serait une course. Décision : l'état de la machine appartient au SEUL
 * fil audio ; le fil HTTP ne fait que déposer.
 *
 *   FIL HTTP (producteur unique de `ring`)   : valide la taille (rejet = compteur `rejected`, atomique,
 *     propre à ce fil), copie le paquet {seq, instant de réception, échantillons} dans la case `tail`
 *     de l'anneau, puis publie `tail` (release). Plein => rend TALK_PUT_RING_FULL et compte, sans rien
 *     écraser (un producteur ne peut pas retirer le plus ancien : c'est le geste du lecteur).
 *   FIL AUDIO (consommateur unique, propriétaire de tout le reste) : au début de pull(), vide l'anneau
 *     (acquire sur `tail`) et REJOUE chaque paquet dans l'ordre, avec SON instant de réception, par la
 *     logique exacte de put() du Python (resynchro, désordre avant départ, doublon/retard, débordement),
 *     PUIS fait le travail de pull() (inactivité, préremplissage, remplissage, fondu, dérive). Puis publie
 *     `head` (release) pour rendre les cases.
 * Pourquoi c'est identique au Python : celui-ci exécutait put et pull l'un après l'autre sous verrou ;
 * le rejeu à l'instant d'origine reproduit CETTE séquence, avec les mêmes horodatages. La seule
 * différence observable : un put arrivé APRÈS le début du drain d'un pull n'est vu qu'au pull suivant
 * (au plus un bloc de 10 ms, équivalent à l'issue d'une course sur le verrou).
 * Resynchro et dérive vivent donc côté audio : toutes deux touchent paquets et séquence des deux côtés
 * du Python ; les placer côté HTTP imposerait un verrou ou un état à double écrivain.
 * Les compteurs et l'état publié (`playing`, `buffer`, `last_seq`, `last_rx`) sont des atomiques relâchés
 * à un seul écrivain (le fil audio, sauf `rejected`/`ring_full` : le fil HTTP) : talk_jitter_stats peut
 * être lu de n'importe quel fil, avec au plus un bloc de retard.
 *
 * Aucune allocation après l'initialisation : l'anneau, le réservoir de paquets en attente et le paquet
 * en cours sont des tableaux de taille fixe dans la structure, dimensionnés par les constantes.
 */
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "talk_jitter.h"

#define TJ_RING 128                                   /* paquets déposés entre deux pull (10 ms) : très large */
#define TJ_POOL 64                                    /* max 250 ms / 240 trames = 50 en attente, +1 avant rognage */
_Static_assert((int)(TALK_MAX_MS * TALK_FS / 1000) / TALK_MIN_FRAMES + 2 <= TJ_POOL, "pool trop petit");
_Static_assert((TJ_RING & (TJ_RING - 1)) == 0, "anneau : puissance de 2");

typedef struct { int64_t seq, t_ns; int32_t n; int16_t data[TALK_MAX_FRAMES]; } tj_slot_t;

struct talk_jitter {
    /* constantes d'instance (écrites à l'init) */
    int32_t target, max;
    int64_t timeout_ns;

    /* anneau SPSC : producteur = fil HTTP, consommateur = fil audio */
    _Atomic uint32_t head, tail;
    tj_slot_t ring[TJ_RING];

    /* ── état du fil audio SEUL ── */
    tj_slot_t pool[TJ_POOL];                          /* paquets en attente, réservoir (seq/data) */
    int32_t ord[TJ_POOL];                             /* indices de pool triés par seq croissante */
    int32_t n_pkts, free_n, free_stack[TJ_POOL];
    int32_t buffered;                                 /* cur_len + somme des tailles en attente */
    int16_t cur[TALK_MAX_FRAMES];                     /* paquet en cours de lecture, [cur_pos, cur_pos+cur_len) */
    int32_t cur_pos, cur_len;
    int64_t next_seq; int32_t has_next_seq;
    int32_t playing, started;
    int32_t above;
    float xf[TALK_XFADE]; int32_t has_xf;
    int64_t last_rx; int32_t has_rx;

    /* ── publié (relâché) ── */
    _Atomic uint64_t packets, underruns, overflows, lost, late, resyncs, rejected, trims, ring_full;
    _Atomic int64_t pub_last_seq, pub_last_rx;
    _Atomic int32_t pub_has_last_seq, pub_has_rx, pub_playing, pub_buffer;
};

#define INC(c) atomic_fetch_add_explicit(&(c), 1, memory_order_relaxed)
#define ADD(c, v) atomic_fetch_add_explicit(&(c), (uint64_t)(v), memory_order_relaxed)
#define LD(c) atomic_load_explicit(&(c), memory_order_relaxed)
#define ST(c, v) atomic_store_explicit(&(c), (v), memory_order_relaxed)

int talk_jitter_abi_version(void) { return TALK_ABI; }
size_t talk_jitter_sizeof(void) { return sizeof(struct talk_jitter); }

/* ----------------------------------------------------------------------------- état (fil audio) */
static void tj_clear(talk_jitter_t *t) {              /* = _clear() : ne touche NI aux compteurs NI à last_seq */
    t->n_pkts = 0;
    t->free_n = TJ_POOL;
    for (int i = 0; i < TJ_POOL; i++) t->free_stack[i] = TJ_POOL - 1 - i;
    t->cur_pos = t->cur_len = 0;
    t->buffered = 0;
    t->has_next_seq = 0;
    t->playing = 0;
    t->above = 0;
    t->has_xf = 0;
    t->started = 0;
    t->has_rx = 0;
}

/* rang de seq dans ord (recherche dichotomique) ; retourne 1 si présent. *pos = rang d'insertion sinon. */
static int tj_find(const talk_jitter_t *t, int64_t seq, int *pos) {
    int lo = 0, hi = t->n_pkts;
    while (lo < hi) {
        int mid = (lo + hi) / 2;
        int64_t s = t->pool[t->ord[mid]].seq;
        if (s == seq) { *pos = mid; return 1; }
        if (s < seq) lo = mid + 1; else hi = mid;
    }
    *pos = lo;
    return 0;
}

static void tj_remove_at(talk_jitter_t *t, int pos) { /* rend la case au réservoir */
    int idx = t->ord[pos];
    t->buffered -= t->pool[idx].n;
    memmove(&t->ord[pos], &t->ord[pos + 1], (size_t)(t->n_pkts - pos - 1) * sizeof(int32_t));
    t->n_pkts--;
    t->free_stack[t->free_n++] = idx;
}

/* = put() du Python, rejoué par le fil audio pour un paquet déposé. */
static void tj_ingest(talk_jitter_t *t, const tj_slot_t *s) {
    const int64_t now = s->t_ns, seq = s->seq;
    if (t->has_rx && now - t->last_rx > t->timeout_ns) tj_clear(t);   /* source revenue après un silence */
    t->last_rx = now; t->has_rx = 1;
    INC(t->packets);
    ST(t->pub_last_seq, seq); ST(t->pub_has_last_seq, 1);
    if (!t->has_next_seq) { t->next_seq = seq; t->has_next_seq = 1; }
    else {
        int64_t d;
        int jump = __builtin_sub_overflow(seq, t->next_seq, &d) || d > TALK_RESYNC_SEQ || d < -(int64_t)TALK_RESYNC_SEQ;
        if (jump) {                                   /* client relancé (numérotation repartie) */
            INC(t->resyncs);
            tj_clear(t);
            t->last_rx = now; t->has_rx = 1;
            t->next_seq = seq; t->has_next_seq = 1;
        }
    }
    int pos;
    int dup = tj_find(t, seq, &pos);
    if (seq < t->next_seq && !t->started && !dup) t->next_seq = seq;  /* désordre AVANT le départ : on recule */
    if (seq < t->next_seq || dup) { INC(t->late); return; }           /* déjà passé ou en double */
    int idx = t->free_stack[--t->free_n];
    t->pool[idx].seq = seq; t->pool[idx].n = s->n;
    memcpy(t->pool[idx].data, s->data, (size_t)s->n * sizeof(int16_t));
    memmove(&t->ord[pos + 1], &t->ord[pos], (size_t)(t->n_pkts - pos) * sizeof(int32_t));
    t->ord[pos] = idx; t->n_pkts++; t->buffered += s->n;
    while (t->buffered > t->max) {                    /* overflow : le plus ancien part */
        if (t->n_pkts == 0) {
            int cut = t->cur_len - t->max;            /* cur = cur[size-max:] */
            t->cur_pos += cut; t->cur_len -= cut; t->buffered -= cut;
        } else {
            int64_t old = t->pool[t->ord[0]].seq;
            tj_remove_at(t, 0);
            if (old == t->next_seq) t->next_seq = old + 1;
        }
        INC(t->overflows);
    }
}

/* = _refill() : amène le prochain paquet dans cur (vide à l'appel) ; 1 si fait. Un trou est abandonné
 * quand le tampon contient déjà de quoi lire au-delà : `lost` et saut. */
static int tj_refill(talk_jitter_t *t) {
    if (t->n_pkts == 0) return 0;
    int pos, idx;
    if (tj_find(t, t->next_seq, &pos)) {
        idx = t->ord[pos];
        t->next_seq++;
    } else {
        pos = 0;
        if (t->buffered < t->target) return 0;        /* on attend encore le retardataire */
        idx = t->ord[0];
        int64_t nxt = t->pool[idx].seq;
        ADD(t->lost, nxt - t->next_seq);
        t->next_seq = nxt + 1;
    }
    const int n = t->pool[idx].n;
    memcpy(t->cur, t->pool[idx].data, (size_t)n * sizeof(int16_t));
    t->cur_pos = 0; t->cur_len = n;
    tj_remove_at(t, pos);                             /* retire n de buffered ... */
    t->buffered += n;                                 /* ... qui est passé dans cur */
    return 1;
}

static inline float tj_f(int16_t v) { return (float)v / 32768.0f; }   /* exact (puissance de 2) */

/* = _take(k) : k échantillons du flux, silence si le tampon est à sec. */
static void tj_take(talk_jitter_t *t, float *o, int k) {
    memset(o, 0, (size_t)k * sizeof(float));
    int f = 0;
    while (f < k) {
        if (t->cur_len == 0 && !tj_refill(t)) break;
        int j = k - f < t->cur_len ? k - f : t->cur_len;
        for (int i = 0; i < j; i++) o[f + i] = tj_f(t->cur[t->cur_pos + i]);
        t->cur_pos += j; t->cur_len -= j; t->buffered -= j; f += j;
    }
}

static void tj_drift(talk_jitter_t *t, int n) {       /* tampon durablement trop plein : retire 10 ms */
    const int trim = (int)(TALK_TRIM_MS * TALK_FS / 1000);
    if (t->buffered <= t->target + (int)(TALK_TRIM_MARGIN_MS * TALK_FS / 1000) + trim + TALK_XFADE) {
        t->above = 0;
        return;
    }
    t->above += n;
    if (t->above < (int)(TALK_TRIM_DWELL_MS * TALK_FS / 1000)) return;
    t->above = 0;
    tj_take(t, t->xf, TALK_XFADE); t->has_xf = 1;     /* ce qui aurait suivi ... */
    float tmp[TALK_XFADE];                            /* ... puis 10 ms jetées, par morceaux (même flux) */
    for (int left = trim; left > 0; ) {
        int k = left < TALK_XFADE ? left : TALK_XFADE;
        tj_take(t, tmp, k);
        left -= k;
    }
    INC(t->trims);
}

/* ----------------------------------------------------------------------------- initialisation */
int talk_jitter_init(talk_jitter_t *t, double target_ms, double max_ms, double timeout_ms) {
    if (!t || max_ms > TALK_MAX_MS || target_ms > max_ms || target_ms < 0.0) return -1;
    memset(t, 0, sizeof *t);
    t->target = (int)(target_ms * TALK_FS / 1000);
    t->max = (int)(max_ms * TALK_FS / 1000);
    t->timeout_ns = (int64_t)(timeout_ms * 1e6);
    tj_clear(t);
    return 0;
}

talk_jitter_t *talk_jitter_create(double target_ms, double max_ms, double timeout_ms) {
    talk_jitter_t *t = aligned_alloc(64, (sizeof *t + 63) & ~(size_t)63);
    if (!t) return NULL;
    if (talk_jitter_init(t, target_ms, max_ms, timeout_ms) != 0) { free(t); return NULL; }
    return t;
}

void talk_jitter_destroy(talk_jitter_t *t) { free(t); }

void talk_jitter_reset_counters(talk_jitter_t *t) {
    ST(t->packets, 0); ST(t->underruns, 0); ST(t->overflows, 0); ST(t->lost, 0); ST(t->late, 0);
    ST(t->resyncs, 0); ST(t->rejected, 0); ST(t->trims, 0); ST(t->ring_full, 0);
    ST(t->pub_has_last_seq, 0);
}

/* ----------------------------------------------------------------------------- FIL HTTP */
int talk_jitter_put(talk_jitter_t *t, int64_t seq, const int16_t *samples, int n_frames, int64_t now_ns) {
    if (n_frames < TALK_MIN_FRAMES || n_frames > TALK_MAX_FRAMES) { INC(t->rejected); return TALK_PUT_REJECTED; }
    uint32_t tail = atomic_load_explicit(&t->tail, memory_order_relaxed);   /* nous seuls l'écrivons */
    uint32_t head = atomic_load_explicit(&t->head, memory_order_acquire);
    if (tail - head >= TJ_RING) { INC(t->ring_full); return TALK_PUT_RING_FULL; }
    tj_slot_t *s = &t->ring[tail & (TJ_RING - 1)];
    s->seq = seq; s->t_ns = now_ns; s->n = n_frames;
    memcpy(s->data, samples, (size_t)n_frames * sizeof(int16_t));
    atomic_store_explicit(&t->tail, tail + 1, memory_order_release);
    return TALK_PUT_OK;
}

/* ----------------------------------------------------------------------------- FIL AUDIO */
static void tj_publish(talk_jitter_t *t) {
    ST(t->pub_playing, t->playing); ST(t->pub_buffer, t->buffered);
    ST(t->pub_has_rx, t->has_rx); ST(t->pub_last_rx, t->last_rx);
}

void talk_jitter_pull(talk_jitter_t *t, float *out, int n, int64_t now_ns) {
    memset(out, 0, (size_t)n * sizeof(float));
    uint32_t head = atomic_load_explicit(&t->head, memory_order_relaxed);   /* nous seuls l'écrivons */
    uint32_t tail = atomic_load_explicit(&t->tail, memory_order_acquire);
    while (head != tail) { tj_ingest(t, &t->ring[head & (TJ_RING - 1)]); head++; }
    atomic_store_explicit(&t->head, head, memory_order_release);

    if (!t->has_rx) { tj_publish(t); return; }
    if (now_ns - t->last_rx > t->timeout_ns) {        /* inactive : silence, tampon rendu */
        tj_clear(t); tj_publish(t); return;
    }
    if (!t->playing) {
        if (t->buffered < t->target) { tj_publish(t); return; }
        t->playing = t->started = 1;
    }
    int filled = 0;
    while (filled < n) {
        if (t->cur_len == 0 && !tj_refill(t)) break;
        int k = n - filled < t->cur_len ? n - filled : t->cur_len;
        for (int i = 0; i < k; i++) out[filled + i] = tj_f(t->cur[t->cur_pos + i]);
        t->cur_pos += k; t->cur_len -= k; t->buffered -= k; filled += k;
    }
    if (t->has_xf) {
        int m = n < TALK_XFADE ? n : TALK_XFADE;
        for (int i = 0; i < m; i++) {
            float w = (float)(i + 1) / (float)(TALK_XFADE + 1);
            out[i] = t->xf[i] * (1.0f - w) + out[i] * w;
        }
        t->has_xf = 0;
    }
    if (filled == n) tj_drift(t, n);
    if (filled < n) { INC(t->underruns); t->playing = 0; }
    tj_publish(t);
}

void talk_jitter_stats(talk_jitter_t *t, talk_jitter_stats_t *st, int64_t now_ns) {
    st->packets = LD(t->packets); st->underruns = LD(t->underruns); st->overflows = LD(t->overflows);
    st->lost = LD(t->lost); st->late = LD(t->late); st->resyncs = LD(t->resyncs);
    st->rejected = LD(t->rejected); st->trims = LD(t->trims); st->ring_full = LD(t->ring_full);
    st->last_seq = LD(t->pub_last_seq); st->has_last_seq = LD(t->pub_has_last_seq);
    st->playing = LD(t->pub_playing); st->buffer_samples = LD(t->pub_buffer);
    st->active = LD(t->pub_has_rx) && now_ns - LD(t->pub_last_rx) <= t->timeout_ns;
}
