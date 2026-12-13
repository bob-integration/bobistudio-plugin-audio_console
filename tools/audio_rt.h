// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* audio_rt.h — le FIL AUDIO de la console en C (étape 5 de docs/chantiers/CONSOLE_FIL_AUDIO_C.md).
 *
 * Un fil POSIX créé par le noyau, qui ne touche AUCUN objet Python et ne prend AUCUN verrou que Python tiendrait.
 * Par tour : bascule de plan (pointeur atomique + accusé), attente de l'échéance sur la grille TAI, lecture des
 * entrées (mxl_rt), ordre web (talk_jitter), clips vocaux (rt_rings), UN appel dsp_plan_run, écoute web et
 * vu-mètres (rt_rings), puis libération des sorties à leur heure (le pacer, dans le même fil), écrites par mxl_rt.
 * Voir audio_rt.c pour le détail de chaque protocole et ses justifications.
 *
 * Python reste le CONTRÔLE : il compile les plans, ouvre et rouvre les flux (mxl_rt_reg_*), sert HTTP et lit
 * l'état publié ici (ar_stats_t, anneaux d'ordonnancement) — sans verrou, mots alignés relâchés.
 */
#ifndef AUDIO_RT_H
#define AUDIO_RT_H
#include <stddef.h>
#include <stdint.h>
#include "mxl_rt.h"
#include "talk_jitter.h"
#include "rt_rings.h"

#define AUDIO_RT_ABI 4             /* version de ar_plan_t / ar_stats_t (Python les déclare en ctypes) ; 3 : follow ; 4 : late_ev */

#define AR_MAX_LISTEN 16           /* bus d'écoute adressables (un diffuseur rt_listen par bus) */
#define AR_MAX_VOICE 64            /* clips d'identification vocale (un rt_voice par nœud) */
#define AR_MAX_IN 256              /* entrées MXL (cases de mxl_rt) dont le tampon de lecture est connu ici */
#define AR_PACER_Q 8               /* blocs retenus par le pacer au plus (au-delà : le plus ancien est jeté, compté) */
#define AR_SCHED_RING 12000        /* = runtime.SCHED_RING : 60 s à B = 240 */
#define AR_REANCHOR_NS 500000000LL /* = runtime.REANCHOR_S */
/* LATE-BLOCK LOG (ABI 4, 2026-11-09): the last AR_LATE_RING late blocks, AR_LATE_W words each —
 * {TAI now (ns), lag past the deadline (ns), time spent writing outputs (pacer_flush) since the previous block (ns),
 *  previous block's run_block (ns), TAI − MONOTONIC drift since the previous block (ns), MONOTONIC now (ns)}.
 * Why: on dell-1 a burst of 27 late blocks (16/16) left NO trace on the console's CPU (woke on time, computed fast):
 * the cause is in what the thread measures, not in the scheduler — this says which. */
#define AR_LATE_RING 32
#define AR_LATE_W 6

/* GROUPE « AU FIL DE L'EAU » (2026-11-07) : le flux est lu derrière SA tête d'écriture, délai automatique — mêmes
 * constantes que runtime.FOLLOW_* (la boucle Python applique la même règle). État par flux : 4 mots int64. */
#define AR_FOLLOW_W     4          /* {délai (éch., -1 = flux calé), avance mini de la fenêtre, blocs de la fenêtre, sauts} */
#define AR_FOLLOW_GUARD 96         /* avance gardée derrière la tête : 2 ms */
#define AR_FOLLOW_STEP  48         /* le délai bouge par millisecondes entières */
#define AR_FOLLOW_MAX   9600       /* = console_model.READ_DELAY_MAX */
#define AR_FOLLOW_WIN_NS 2000000000LL  /* fenêtre d'observation avant de redescendre : 2 s */
#define AR_FOLLOW_QUIET 1e-3f      /* redescente seulement sur un bloc sous −60 dBFS : le saut ne s'entend pas */

/* nature d'un flux d'entrée du plan (flow_kind) : >= 0 = case mxl_rt */
#define AR_FLOW_WEB   (-1)         /* ordre web : talk_jitter */
#define AR_FLOW_VOICE (-2)         /* clip vocal : rt_voice (flow_arg = case de la table des voix) */
#define AR_FLOW_NONE  (-3)         /* rien (silence + compteur du plan) */

/* codes de refus de audio_rt_start / audio_rt_create (Python les traduit en codes stables) */
#define AR_OK          0
#define AR_E_ARG      -1
#define AR_E_GUARD    -2           /* garde SIGBUS absente ou déplacée (installée AVANT faulthandler / signal.signal) */
#define AR_E_RUNNING  -3
#define AR_E_THREAD   -4           /* pthread_create a échoué */
#define AR_E_NOPLAN   -5           /* aucun plan publié */
#define AR_E_NOMEM    -6
#define AR_E_STOPPED  -7

/* Plan publié par Python : tout est POSSÉDÉ par Python (tableaux numpy gardés vivants par le plan) jusqu'à ce que
 * le C ait accusé un plan plus récent ET que le pacer ne retienne plus de bloc de celui-ci (pacer_min_gen). */
typedef struct {
    uint64_t gen;                  /* numéro unique croissant (Python) */
    const void *table;             /* table de dsp_plan_run */
    int32_t nrows, B;
    float *pool; int64_t pool_n;
    double *pool64; int64_t pool64_n;
    uint64_t *fp; int32_t *fr;     /* pointeurs / rangées des flux, écrits ici à chaque bloc (format dsp_plan_run) */
    int32_t nflows, margin;        /* M : marge de lecture (échantillons) */
    int32_t fs, talk_drain;        /* fréquence ; 1 = ordre web servi mais non câblé : tampon vidé quand même */
    const int32_t *flow_kind;      /* nflows : case mxl_rt | AR_FLOW_* */
    const int32_t *flow_arg;       /* nflows : case de voix (AR_FLOW_VOICE) */
    float *special;                /* nflows × B : blocs de l'ordre web / des clips (1 rangée chacun) */
    const double *voice_prm;       /* nflows × 2 : {actif (signal « voice »), niveau dBFS} — écrits par Python */
    int32_t nout, out_floats;      /* sorties ; flottants d'un bloc de toutes les sorties (Σ nch × B) */
    const int32_t *out_slot;       /* nout : case mxl_rt de la sortie */
    const uint64_t *out_ptr;       /* nout : tampon (nch, B) du flux publié */
    const int32_t *out_nch;        /* nout */
    float *pacer_store;            /* AR_PACER_Q × out_floats */
    int32_t chunk, meter_every;    /* tranche de libération (mxl_io.chunk_size(B)) ; blocs entre deux relèves */
    int32_t nlisten, nseg;
    const int32_t *listen_slot;    /* nlisten : case de la table des diffuseurs */
    const uint64_t *listen_ptr;    /* nlisten : tampon (largeur, B) du bus d'écoute */
    const int32_t *listen_nch;
    const uint64_t *seg_ptr;       /* nseg : zones de mesure (mots de 8 octets) copiées à chaque relève */
    const int32_t *seg_n;
    const uint64_t *seg_mask;      /* nseg : bit w = le mot w est remis à zéro après la relève */
    int32_t nr128, snap_n;         /* sonies R128 ajoutées à l'instantané (6 doubles chacune) ; taille totale */
    const uint64_t *r128_mem;
    double *snap;                  /* snap_n doubles : zone de rassemblement (fil audio) */
    rt_meter_t *meter;             /* publication de l'instantané (rt_meter_publish) */
    const int32_t *flow_delay;     /* nflows : DÉLAI DE LECTURE (échantillons, >= 0) — le flux est lu à r0 − délai, celui de
                                    * son groupe de calage (2026-10-28) ; l'échéance du bloc ne bouge pas */
    int64_t *follow;               /* nflows × AR_FOLLOW_W : flux d'un groupe « au fil de l'eau » (délai >= 0) ou calé (-1) ;
                                    * ÉCRIT par le fil audio (seul écrivain), lu par Python sans verrou (relâché) */
} ar_plan_t;

/* État publié (un écrivain : le fil audio ; lecture Python sans verrou, valeurs relâchées). */
typedef struct {
    uint64_t blocks, late_blocks, reanchors, errors;
    int64_t last_rc;               /* dernier code non nul de dsp_plan_run */
    uint64_t pacer_chunks, pacer_pending, pacer_dropped;
    uint64_t ack_gen;              /* plan EN SERVICE (accusé) */
    uint64_t pacer_min_gen;        /* plus vieux plan encore retenu par le pacer (= ack_gen s'il est vide) */
    uint64_t sched_n;              /* blocs inscrits dans les anneaux d'ordonnancement */
    uint64_t meter_pubs;           /* relèves publiées */
    int64_t r0;                    /* index du prochain bloc d'entrée (-1 : pas encore ancré) */
    int64_t due_tai;               /* échéance du bloc en attente (ns TAI) */
    double cpu_load, cpu_load_max, compute_ms;
    uint32_t running, phase;       /* phase : 0 attente, 1 calcul */
    int32_t rt_requested, rt_ok, rt_err;  /* SCHED_FIFO : priorité demandée, accordée ?, errno sinon */
    int32_t pad;
    uint64_t steps, swaps;
    uint64_t late_seq;             /* late blocks logged so far (slot = seq % AR_LATE_RING) — ABI 4 */
    int64_t late_ev[AR_LATE_RING][AR_LATE_W];
} ar_stats_t;

typedef struct audio_rt audio_rt_t;
typedef uint64_t (*ar_time_fn)(void);

int audio_rt_abi_version(void);
size_t audio_rt_plan_size(void);
size_t audio_rt_stats_size(void);

/* ---- contrôle (Python) ---- */
/* Crée l'objet (UNE allocation). mx : table mxl_rt (peut être NULL : aucune E/S MXL, tests) ; tj : tampon de gigue
 * de l'ordre web (NULL = silence) ; get_time : horloge TAI (mxlGetTime). sync_clock : 1 = l'ordre web lit le temps
 * passé à audio_rt_step_once (tests synchrones), 0 = CLOCK_MONOTONIC (le temps de talk_jitter_put côté HTTP). */
audio_rt_t *audio_rt_create(mxl_rt_t *mx, talk_jitter_t *tj, ar_time_fn get_time, int sync_clock);
void audio_rt_destroy(audio_rt_t *rt);          /* le fil doit être arrêté */
const ar_stats_t *audio_rt_stats(const audio_rt_t *rt);
const double *audio_rt_sched(const audio_rt_t *rt, int which);   /* 0 : réveil, 1 : fin de bloc (µs) */
/* Tampon de lecture d'une case d'entrée mxl_rt (le même que mxl_rt_reg_in) : rows × max_n floats. */
int audio_rt_set_in_buffer(audio_rt_t *rt, int slot, float *buf, int rows, int max_n);
void audio_rt_set_listen(audio_rt_t *rt, int slot, rt_listen_t *h);   /* pointeur atomique, objet jamais libéré en marche */
void audio_rt_set_voice(audio_rt_t *rt, int slot, rt_voice_t *v);
/* Publie un plan. Rend le plan PRÉCÉDEMMENT en attente que le fil n'a jamais pris (Python peut le démonter tout de
 * suite), ou NULL. */
ar_plan_t *audio_rt_publish(audio_rt_t *rt, ar_plan_t *p);
uint64_t audio_rt_acked(const audio_rt_t *rt);
/* Fil réel. prio > 0 : SCHED_FIFO demandé (refus publié dans rt_ok / rt_err, jamais une erreur). 0 ou AR_E_*. */
int audio_rt_start(audio_rt_t *rt, int prio);
int audio_rt_stop(audio_rt_t *rt);              /* demande l'arrêt et attend la fin du fil */

/* ---- test SYNCHRONE : exactement un tour du fil, sans dormir, à l'instant TAI now_ns ----
 * Libère les tranches échues à now_ns, prend le plan en attente, ancre/réancre la grille et compte les retards
 * comme le fil, exécute le bloc (comme si l'attente avait duré jusqu'à l'échéance), puis libère ce qui est échu à
 * max(now_ns, échéance). Rend 0 ou AR_E_*. Jamais pendant que le fil réel tourne. */
int audio_rt_step_once(audio_rt_t *rt, int64_t now_ns);
/* Libère les tranches échues à now_ns (tests : vider le pacer à la fin). Rend le nombre de tranches. */
int audio_rt_pacer_flush(audio_rt_t *rt, int64_t now_ns);

#endif
