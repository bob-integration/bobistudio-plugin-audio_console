// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* rt_rings.c — trois échanges du futur fil audio C (étape 3 de CONSOLE_FIL_AUDIO_C.md), au comportement
 * IDENTIQUE à l'actuel Python (src/mxl_io.py ListenHub/ListenClient/to_pcm16, src/runtime.py _voice_block,
 * src/engine.py Plan.meters). C11, stdatomic. Compiler avec -ffp-contract=off (le mono 0.5*(a+b) et le
 * produit clip*niveau doivent arrondir comme numpy) et SANS -ffast-math (rintf = arrondi pair comme np.rint).
 * Aucune allocation hors des `create`. Aucun verrou. Le fil audio n'attend jamais personne.
 *
 * ══ 1. ÉCOUTE WEB : fil audio -> fil(s) HTTP ═══════════════════════════════════════════════════════════
 * DÉCISION : la conversion int16 et le découpage en morceaux de 10 ms se font EN C, côté écrivain.
 *   Pourquoi : (a) c'est la seule façon d'avoir UNE conversion par morceau pour N clients (Python refaisait
 *   to_pcm16 une fois par morceau, partagé) sans que l'anneau transporte des blocs de taille variable
 *   (B quelconque) que Python devrait ensuite recoller ; (b) l'arithmétique est triviale à rendre
 *   identique au bit (rintf + saturation) et le test la compare à to_pcm16 sur des millions de valeurs ;
 *   (c) le travail est ~1500 opérations par 10 ms, négligeable, et il enlève au GIL tout le coût
 *   du fil HTTP (qui n'a plus qu'un memcpy à faire).
 * TOPOLOGIE : un anneau UNIQUE, un écrivain (le fil audio), N lecteurs (<= 4) qui ont CHACUN sa position.
 *   Le fil audio ne connaît pas les clients : il ne fait que publier les morceaux numérotés k = 0, 1, 2...
 *   dans la case k % 128 (seqlock par case : seq 2k+1 = en cours d'écriture, 2k+2 = morceau k complet),
 *   puis `head` = k+1 (release). Un anneau par client aurait obligé l'écrivain à itérer sur une liste
 *   changeante (ouverture/fermeture concurrente) : l'anneau commun n'a aucune structure partagée mutable.
 * PERTES, identiques au Python : une file de RT_LISTEN_QUEUE = 100 morceaux par client (1 s). Le lecteur
 *   calcule son retard `head - pos` ; au-delà de 100 il saute les plus anciens et les COMPTE (dropped).
 *   Python jetait le plus ancien à chaque put d'une file pleine ; sauter paresseusement à la lecture donne
 *   exactement le même nombre cumulé et les mêmes morceaux restants (les 100 plus récents). Un client lent
 *   ne ralentit jamais l'écrivain (il n'écrit que dans l'anneau). La case lue peut être réécrite pendant la
 *   copie (lecteur très lent : retard 100 + écrivain qui avance) : la validation du seqlock la rejette
 *   et le lecteur recommence avec le retard recalculé.
 * ÉCARTS : (1) Python gardait des `bytes` par client, ici le lecteur copie dans un tampon fourni (zéro
 *   allocation) ; (2) get(timeout) bloquant est remplacé par un read non bloquant : Python sonde (2 ms) ;
 *   (3) NaN en entrée : numpy et C divergent (clip de NaN) — le moteur n'en produit jamais, non couvert ;
 *   (4) l'ouverture du premier client repart d'un bord de morceau comme Python (époque `epoch` : l'écrivain
 *   vide son report au premier push suivant) ; (5) le mono est toujours calculé (Python seulement si un
 *   client mono existe) : sans effet observable.
 *
 * ══ 2. CLIPS VOCAUX : Python -> fil audio ═══════════════════════════════════════════════════════════════
 * Python possède le tampon float32 (clip + 1 s de silence, comme `voices[nid]["clip"]`) et le dépose par
 * rt_voice_set : il écrit le descripteur {pointeur, n}, puis publie `cur` = (numéro<<8 | présent) en release.
 * Le fil audio, à rt_voice_poll (début de chaque bloc), lit `cur` (acquire) ; si le numéro a changé il copie
 * le descripteur dans ses variables locales, remet la position à 0 (le Python recréait l'entrée avec pos=0)
 * et ACCUSE (`acked` = numéro, release). Python ne libère/ne modifie l'ancien tampon qu'une fois
 * acked >= numéro du remplacement qui l'a supplanté, et ne peut déposer le suivant qu'après l'accusé
 * (rt_voice_set renvoie 0 sinon) : le descripteur n'est donc jamais écrit pendant que le fil audio le lit.
 * Sans verrou, sans allocation côté audio. Si le fil audio ne tourne pas (aucun poll) l'accusé ne vient
 * pas : Python ne libère alors rien tant que le fil vit, et peut tout libérer à l'arrêt du fil.
 * Arithmétique : out[i] = clip[(pos+i) % n] * (float)db_lin(level) — float32 * scalaire converti en float32,
 * comme numpy ; db_lin(db) = 0 si db <= -120, sinon pow(10, db/20) (libm, comme l'opérateur ** de Python).
 *
 * ══ 3. VU-MÈTRES : fil audio -> Python ═════════════════════════════════════════════════════════════════
 * Aujourd'hui `Plan.meters(reset=True)` lit des tampons float64 que le fil audio accumule (crêtes = max,
 * Σ² = somme, compteurs, réductions de gain) puis les REMET À ZÉRO depuis Python : course avec
 * l'accumulation (une trace perdue ou lue à moitié). Disposition proposée : toutes les cases de mesure
 * d'un plan dans UNE zone contiguë de doubles (les slots de SLOT_N=16 de `plan.slots` : strip, bus,
 * talkback, direct, mm, strip_pre ; les slots de modules `_mod_slots` ; les 4 cases `over` ; les états
 * `corr:*`), avec un masque d'octets « remis à zéro par une relève » : tout ce que meters(reset=True)
 * met à zéro vaut 1, tout le reste (over[1], verrouillé jusqu'à reset_over ; slots direct/mm non lus) vaut 0.
 * Le fil audio accumule dans cette zone (ses pools actuels deviennent des vues dessus), et :
 *   - rt_meter_request (Python) incrémente un ticket ;
 *   - rt_meter_collect (fil audio, début de bloc) : si ticket nouveau, PUBLIE la zone (seqlock) puis met à
 *     zéro les cases masquées, puis accuse (`done`). La remise à zéro est faite par le seul écrivain, entre
 *     deux blocs : aucune perte, aucun doublon (la somme des relèves = le total accumulé) ;
 *   - rt_meter_read (Python) lit la dernière publication, cohérente (seqlock, nouvelle tentative).
 * Un objet rt_meter sert OU la publication continue (rt_meter_publish, sans remise à zéro) OU la relève
 * sur demande (collect) : pour les deux, deux objets. Un seul demandeur à la fois (verrou Python) : deux
 * tickets servis par une seule relève lui donneraient la même zone deux fois.
 */
#include <math.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "rt_rings.h"

int rt_rings_abi_version(void) { return RT_RINGS_ABI; }

#ifdef RT_RINGS_TEST
#include <time.h>
long rt_test_read_delay_ns;                 /* TEST : pause au milieu de la copie du lecteur (force la réécriture) */
static void test_read_delay(void)
{
    if (rt_test_read_delay_ns > 0) {
        struct timespec t = {0, rt_test_read_delay_ns};
        nanosleep(&t, NULL);
    }
}
#define TEST_READ_HOOK() test_read_delay()
#else
#define TEST_READ_HOOK() ((void)0)
#endif

#define LD(a) atomic_load_explicit(&(a), memory_order_relaxed)
#define ST(a, v) atomic_store_explicit(&(a), (v), memory_order_relaxed)

/* ── conversion de référence ── */
void rt_to_pcm16(const float *x, int16_t *y, int n)
{
    for (int i = 0; i < n; i++) {
        float v = x[i] * 32768.0f;
        if (v < -32768.0f) v = -32768.0f;
        if (v > 32767.0f) v = 32767.0f;
        y[i] = (int16_t)rintf(v);
    }
}

/* ════════════════════════ 1. écoute web ════════════════════════ */
#define ST_WORDS (RT_LISTEN_CHUNK)          /* 480 trames stéréo int16 = 480 mots de 32 bits */
#define MO_WORDS (RT_LISTEN_CHUNK / 2)      /* 480 échantillons mono int16 = 240 mots */
_Static_assert((RT_LISTEN_CAP & (RT_LISTEN_CAP - 1)) == 0 && RT_LISTEN_CAP > RT_LISTEN_QUEUE + 8, "anneau");

typedef struct {
    _Atomic uint64_t seq;                   /* 2k+1 : morceau k en cours d'écriture ; 2k+2 : morceau k complet */
    _Atomic uint32_t st[ST_WORDS], mo[MO_WORDS];
} ls_slot_t;

struct rt_listen {
    _Atomic uint64_t head;                  /* morceaux publiés (écrivain : le fil audio) */
    ls_slot_t slot[RT_LISTEN_CAP];
    /* clients : la position `pos` est propre au lecteur de ce client (un seul lecteur à la fois) */
    _Atomic int32_t used[RT_LISTEN_MAX_CLIENTS], mono[RT_LISTEN_MAX_CLIENTS];
    uint64_t pos[RT_LISTEN_MAX_CLIENTS];
    _Atomic uint64_t cdropped[RT_LISTEN_MAX_CLIENTS], hub_dropped;
    _Atomic int32_t nclients;
    _Atomic uint32_t epoch;                 /* ++ à l'ouverture du premier client */
    /* état de l'écrivain */
    float carry[2][RT_LISTEN_CHUNK];
    int32_t fill;
    uint32_t seen_epoch;
};

rt_listen_t *rt_listen_create(void)
{
    return calloc(1, sizeof(rt_listen_t));
}

void rt_listen_destroy(rt_listen_t *h) { free(h); }

static void listen_emit(rt_listen_t *h)
{
    uint64_t k = atomic_load_explicit(&h->head, memory_order_relaxed);
    ls_slot_t *s = &h->slot[k & (RT_LISTEN_CAP - 1)];
    int16_t st[2 * RT_LISTEN_CHUNK], mo[RT_LISTEN_CHUNK];
    float inter[2 * RT_LISTEN_CHUNK], mono[RT_LISTEN_CHUNK];
    for (int i = 0; i < RT_LISTEN_CHUNK; i++) {
        inter[2 * i] = h->carry[0][i];
        inter[2 * i + 1] = h->carry[1][i];
        mono[i] = 0.5f * (h->carry[0][i] + h->carry[1][i]);
    }
    rt_to_pcm16(inter, st, 2 * RT_LISTEN_CHUNK);
    rt_to_pcm16(mono, mo, RT_LISTEN_CHUNK);
    atomic_store_explicit(&s->seq, 2 * k + 1, memory_order_relaxed);
    atomic_thread_fence(memory_order_release);
    for (int i = 0; i < ST_WORDS; i++) {
        uint32_t w;
        memcpy(&w, &st[2 * i], 4);
        ST(s->st[i], w);
    }
    for (int i = 0; i < MO_WORDS; i++) {
        uint32_t w;
        memcpy(&w, &mo[2 * i], 4);
        ST(s->mo[i], w);
    }
    atomic_store_explicit(&s->seq, 2 * k + 2, memory_order_release);
    atomic_store_explicit(&h->head, k + 1, memory_order_release);
}

void rt_listen_push(rt_listen_t *h, const float *blk, int width, int n)
{
    if (LD(h->nclients) <= 0) return;
    uint32_t e = atomic_load_explicit(&h->epoch, memory_order_acquire);
    if (e != h->seen_epoch) { h->seen_epoch = e; h->fill = 0; }
    const float *r0 = blk, *r1 = width >= 2 ? blk + n : blk;
    for (int i = 0; i < n; i++) {
        h->carry[0][h->fill] = r0[i];
        h->carry[1][h->fill] = r1[i];
        if (++h->fill == RT_LISTEN_CHUNK) { listen_emit(h); h->fill = 0; }
    }
}

int rt_listen_open(rt_listen_t *h, int mono)
{
    for (int c = 0; c < RT_LISTEN_MAX_CLIENTS; c++) {
        if (LD(h->used[c])) continue;
        h->pos[c] = atomic_load_explicit(&h->head, memory_order_acquire);   /* bord vif */
        ST(h->cdropped[c], 0);
        ST(h->mono[c], mono ? 1 : 0);
        atomic_store_explicit(&h->used[c], 1, memory_order_release);
        if (atomic_fetch_add_explicit(&h->nclients, 1, memory_order_acq_rel) == 0)
            atomic_fetch_add_explicit(&h->epoch, 1, memory_order_release);
        return c;
    }
    return -1;
}

void rt_listen_close(rt_listen_t *h, int c)
{
    if (c < 0 || c >= RT_LISTEN_MAX_CLIENTS || !LD(h->used[c])) return;
    atomic_fetch_add_explicit(&h->hub_dropped, LD(h->cdropped[c]), memory_order_relaxed);
    ST(h->cdropped[c], 0);
    atomic_store_explicit(&h->used[c], 0, memory_order_release);
    atomic_fetch_sub_explicit(&h->nclients, 1, memory_order_acq_rel);
}

int rt_listen_read(rt_listen_t *h, int c, void *out)
{
    if (c < 0 || c >= RT_LISTEN_MAX_CLIENTS) return 0;
    int mono = LD(h->mono[c]);
    for (int tries = 0; tries < 16; tries++) {
        uint64_t head = atomic_load_explicit(&h->head, memory_order_acquire), p = h->pos[c];
        if (head - p > RT_LISTEN_QUEUE) {                 /* client lent : on perd le plus ancien, on le compte */
            uint64_t skip = head - p - RT_LISTEN_QUEUE;
            atomic_fetch_add_explicit(&h->cdropped[c], skip, memory_order_relaxed);
            h->pos[c] = p = p + skip;
        }
        if (p == head) return 0;
        ls_slot_t *s = &h->slot[p & (RT_LISTEN_CAP - 1)];
        uint64_t s1 = atomic_load_explicit(&s->seq, memory_order_acquire);
        if (s1 != 2 * p + 2) continue;                     /* réécrite (retard > anneau) : recalculer le retard */
        int nw = mono ? MO_WORDS : ST_WORDS;
        _Atomic uint32_t *src = mono ? s->mo : s->st;
        uint32_t *dst = out;
        for (int i = 0; i < nw; i++) {
            if (i == nw / 2) TEST_READ_HOOK();
            dst[i] = LD(src[i]);
        }
        atomic_thread_fence(memory_order_acquire);
        if (atomic_load_explicit(&s->seq, memory_order_relaxed) != s1) continue;
        h->pos[c] = p + 1;
        return nw * 4;
    }
    return 0;
}

uint64_t rt_listen_client_dropped(rt_listen_t *h, int c)
{
    return (c >= 0 && c < RT_LISTEN_MAX_CLIENTS) ? LD(h->cdropped[c]) : 0;
}

void rt_listen_stats(rt_listen_t *h, rt_listen_stats_t *st)
{
    st->chunks = atomic_load_explicit(&h->head, memory_order_acquire);
    uint64_t d = LD(h->hub_dropped);
    for (int c = 0; c < RT_LISTEN_MAX_CLIENTS; c++)
        if (LD(h->used[c])) d += LD(h->cdropped[c]);
    st->dropped = d;
    st->clients = LD(h->nclients);
    st->max = RT_LISTEN_MAX_CLIENTS;
}

/* ════════════════════════ 2. clips vocaux ════════════════════════ */
struct rt_voice {
    const float *dp;                        /* descripteur : écrit par Python, seulement quand sent == acked */
    int32_t dn;
    _Atomic uint64_t cur;                   /* (numéro << 8) | présent */
    _Atomic uint32_t acked;
    uint32_t sent;                          /* propre à Python */
    /* privé au fil audio */
    const float *p;
    int32_t n, seen;
    int64_t pos;
};

rt_voice_t *rt_voice_create(void) { return calloc(1, sizeof(rt_voice_t)); }
void rt_voice_destroy(rt_voice_t *v) { free(v); }

uint32_t rt_voice_set(rt_voice_t *v, const float *clip, int32_t n)
{
    if (v->sent != atomic_load_explicit(&v->acked, memory_order_acquire)) return 0;
    int present = clip != NULL && n > 0;
    v->dp = present ? clip : NULL;
    v->dn = present ? n : 0;
    v->sent++;
    atomic_store_explicit(&v->cur, ((uint64_t)v->sent << 8) | (present ? 1u : 0u), memory_order_release);
    return v->sent;
}

uint32_t rt_voice_acked(rt_voice_t *v) { return atomic_load_explicit(&v->acked, memory_order_acquire); }

void rt_voice_poll(rt_voice_t *v)
{
    uint64_t c = atomic_load_explicit(&v->cur, memory_order_acquire);
    uint32_t g = (uint32_t)(c >> 8);
    if ((int32_t)g == v->seen) return;
    v->p = (c & 1) ? v->dp : NULL;
    v->n = (c & 1) ? v->dn : 0;
    v->pos = 0;                             /* un clip remplacé repart de 0, comme voices[nid] recréé */
    v->seen = (int32_t)g;
    atomic_store_explicit(&v->acked, g, memory_order_release);
}

double rt_db_lin(double db) { return db <= -120.0 ? 0.0 : pow(10.0, db / 20.0); }

int rt_voice_block(rt_voice_t *v, float *out, int n, double level_db)
{
    rt_voice_poll(v);
    if (!v->p) return 0;
    const float g = (float)rt_db_lin(level_db);
    int64_t p = v->pos, len = v->n;
    for (int i = 0; i < n; i++) {
        out[i] = v->p[p] * g;
        if (++p == len) p = 0;
    }
    v->pos = p;
    return 1;
}

/* ════════════════════════ 3. vu-mètres ════════════════════════ */
struct rt_meter {
    int32_t n;
    uint8_t *mask;
    _Atomic uint64_t seq;                   /* 2j+1 : publication j en cours ; 2j+2 : publication j complète */
    _Atomic uint64_t req, done;
    _Atomic uint64_t *data;
    uint64_t own_seq;                       /* écrivain */
};

rt_meter_t *rt_meter_create(int n, const uint8_t *mask)
{
    if (n <= 0) return NULL;
    rt_meter_t *m = calloc(1, sizeof *m);
    if (!m) return NULL;
    m->n = n;
    m->mask = malloc((size_t)n);
    m->data = calloc((size_t)n, sizeof *m->data);
    if (!m->mask || !m->data) {
        free(m->mask);
        free((void *)m->data);
        free(m);
        return NULL;
    }
    if (mask) memcpy(m->mask, mask, (size_t)n); else memset(m->mask, 1, (size_t)n);
    return m;
}

void rt_meter_destroy(rt_meter_t *m)
{
    if (!m) return;
    free(m->mask);
    free((void *)m->data);
    free(m);
}

void rt_meter_publish(rt_meter_t *m, const double *pool)
{
    uint64_t s = m->own_seq;
    atomic_store_explicit(&m->seq, s + 1, memory_order_relaxed);
    atomic_thread_fence(memory_order_release);
    for (int i = 0; i < m->n; i++) {
        uint64_t w;
        memcpy(&w, &pool[i], 8);
        ST(m->data[i], w);
    }
    m->own_seq = s + 2;
    atomic_store_explicit(&m->seq, s + 2, memory_order_release);
}

int rt_meter_collect(rt_meter_t *m, double *pool)
{
    uint64_t r = atomic_load_explicit(&m->req, memory_order_acquire);
    if (r == LD(m->done)) return 0;
    rt_meter_publish(m, pool);
    for (int i = 0; i < m->n; i++)
        if (m->mask[i]) pool[i] = 0.0;
    atomic_store_explicit(&m->done, r, memory_order_release);
    return 1;
}

uint64_t rt_meter_request(rt_meter_t *m)
{
    return atomic_fetch_add_explicit(&m->req, 1, memory_order_acq_rel) + 1;
}

uint64_t rt_meter_done(rt_meter_t *m) { return atomic_load_explicit(&m->done, memory_order_acquire); }

uint64_t rt_meter_read(rt_meter_t *m, double *dst)
{
    for (int tries = 0; tries < 100000; tries++) {
        uint64_t s1 = atomic_load_explicit(&m->seq, memory_order_acquire);
        if (s1 == 0) return 0;
        if (s1 & 1) continue;
        for (int i = 0; i < m->n; i++) {
            uint64_t w = LD(m->data[i]);
            memcpy(&dst[i], &w, 8);
        }
        atomic_thread_fence(memory_order_acquire);
        if (atomic_load_explicit(&m->seq, memory_order_relaxed) == s1) return s1 / 2;
    }
    return 0;
}

/* ════════════════════════ aides de TEST (compilées avec -DRT_RINGS_TEST) ════════════════════════
 * Fils écrivains créés par le .so pour les tests à deux fils. Absents de la bibliothèque de production. */
#ifdef RT_RINGS_TEST
#include <pthread.h>

static void nap(long ns)
{
    if (ns <= 0) return;
    struct timespec t = {0, ns};
    nanosleep(&t, NULL);
}

typedef struct {
    pthread_t th;
    void *a;
    long n, b, ns;
    volatile int stop;
    volatile long done;
    volatile long stats[8];
} tthread_t;

static void *listen_writer(void *arg)
{
    tthread_t *t = arg;
    rt_listen_t *h = t->a;
    float blk[2 * 4096];
    long B = t->b, g = 0;
    for (long j = 0; j < t->n; j++) {
        for (long i = 0; i < B; i++, g++) {          /* gauche = (g%32768)/32768 ; droite = (morceau%32768)/32768 */
            blk[i] = (float)(g % 32768) / 32768.0f;
            blk[B + i] = (float)((g / RT_LISTEN_CHUNK) % 32768) / 32768.0f;
        }
        rt_listen_push(h, blk, 2, (int)B);
        if (t->ns && (j % 2)) nap(t->ns);
    }
    t->done = 1;
    return NULL;
}

void *rt_test_listen_writer_start(rt_listen_t *h, long nblocks, long B, long nap_ns)
{
    tthread_t *t = calloc(1, sizeof *t);
    t->a = h; t->n = nblocks; t->b = B; t->ns = nap_ns;
    pthread_create(&t->th, NULL, listen_writer, t);
    return t;
}

/* lecteur de clips : stats 0 blocs, 1 vides, 2 mauvais (déchirés/empoisonnés), 3 dernier gen, 4 non monotone */
static void *voice_reader(void *arg)
{
    tthread_t *t = arg;
    rt_voice_t *v = t->a;
    float out[4096];
    float last = 0;
    while (!t->stop) {
        if (!rt_voice_block(v, out, (int)t->b, 0.0)) { t->stats[1]++; nap(t->ns); continue; }
        t->stats[0]++;
        int bad = 0;
        for (long i = 0; i < t->b; i++) if (out[i] != out[0]) bad = 1;
        if (!(out[0] >= 1.0f)) bad = 1;
        if (bad) t->stats[2]++;
        if (out[0] < last) t->stats[4]++;
        last = out[0];
        t->stats[3] = (long)out[0];
        nap(t->ns);
    }
    return NULL;
}

void *rt_test_voice_reader_start(rt_voice_t *v, long B, long nap_ns)
{
    tthread_t *t = calloc(1, sizeof *t);
    t->a = v; t->b = B; t->ns = nap_ns;
    pthread_create(&t->th, NULL, voice_reader, t);
    return t;
}

/* Écrivain de mesures. mode relève : chaque bloc ajoute 1.0 à CHAQUE case, après un collect éventuel ;
 * puis continue de servir les relèves jusqu'à stop. mode publish_only : case = numéro de publication. */
static void *meter_writer(void *arg)
{
    tthread_t *t = arg;
    rt_meter_t *m = t->a;
    int n = m->n, pub = (int)t->stats[7];
    double *pool = calloc((size_t)n, sizeof *pool);
    for (long j = 0; j < t->n; j++) {
        if (pub) {
            for (int i = 0; i < n; i++) pool[i] = (double)(j + 1);
            rt_meter_publish(m, pool);
        } else {
            rt_meter_collect(m, pool);
            for (int i = 0; i < n; i++) pool[i] += 1.0;
        }
        t->stats[0] = j + 1;
        if (t->ns && (j % 8) == 0) nap(t->ns);
    }
    t->done = 1;
    while (!t->stop) {
        if (!pub) rt_meter_collect(m, pool);
        nap(50000);
    }
    free(pool);
    return NULL;
}

void *rt_test_meter_writer_start(rt_meter_t *m, long n_iter, int publish_only, long nap_ns)
{
    tthread_t *t = calloc(1, sizeof *t);
    t->a = m; t->n = n_iter; t->ns = nap_ns; t->stats[7] = publish_only;
    pthread_create(&t->th, NULL, meter_writer, t);
    return t;
}

long rt_test_done(void *p) { return ((tthread_t *)p)->done; }
long rt_test_stat(void *p, int i) { return ((tthread_t *)p)->stats[i]; }
void rt_test_stop_join(void *p)
{
    tthread_t *t = p;
    t->stop = 1;
    pthread_join(t->th, NULL);
    free(t);
}
#endif
