// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/*
 * mxl_rt.c — voir mxl_rt.h pour le contrat, le protocole d'enregistrement et les limites.
 *
 * Correspondance avec le Python à reproduire (src/mxl_io.py + script_templates/bobimxl.py) :
 *   lecture   Io.read -> AudioReader.read_from(start, n) : mxlFlowReaderGetSamplesNonBlocking(h, start + n, n)
 *             (index ONE-PAST-THE-END : l'API rend [index - n, index)), puis plan par canal -> (canaux, n).
 *   écriture  OutPort.put/_write -> AudioWriter.write(index=next_idx) : mxlFlowWriterOpenSamples(h, idx + n, n),
 *             copie par canal dans les fragments, mxlFlowWriterCommitSamples. Même trou/recouvrement/saut.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "mxl_rt.h"

#ifndef MXL_RT_EXTERNAL_GUARD
#define RT_GUARD_IMPLEMENTATION
#endif
#include "rt_guard.h"

#include <stdlib.h>
#include <string.h>
#include <time.h>

/* ---- les structures C doivent avoir la disposition que ctypes déclare (vérifiée à l'init) ---- */
_Static_assert(sizeof(mxl_rt_buf_t) == 16, "mxlBufferSlice");
_Static_assert(sizeof(mxl_rt_multi_t) == 48, "mxlWrappedMultiBufferSlice");
_Static_assert(offsetof(mxl_rt_multi_t, stride) == 32, "stride");
_Static_assert(offsetof(mxl_rt_multi_t, count) == 40, "count");
_Static_assert(sizeof(mxl_rt_in_stats_t) == 96, "stats entrée : Python les lit par ctypes");
_Static_assert(sizeof(mxl_rt_out_stats_t) == 88, "stats sortie : Python les lit par ctypes");

#define LIB_MAJOR_MIN 1
#define LIB_MINOR_MIN 1
#define LIB_MAJOR_MAX_EXCL 1
#define LIB_MINOR_MAX_EXCL 2       /* [1.1.0, 1.2.0) : la 1.2 déplace des structures (appareils mémoire) */

typedef struct {
    mxl_rt_in_stats_t st;
    void *reader;
    float *dst;
    size_t max_n;
    int max_rows;
} in_slot_t __attribute__((aligned(64)));

typedef struct {
    mxl_rt_out_stats_t st;
    void *writer;
} out_slot_t __attribute__((aligned(64)));

struct mxl_rt {
    mxl_rt_abi_t abi;
    int n_in, n_out;
    _Atomic uint64_t busy;          /* impair = le fil audio est dans un appel */
    in_slot_t *in;
    out_slot_t *out;
};

static const float zeros[MXL_RT_FILL_STEP];

#define LD(x)      __atomic_load_n(&(x), __ATOMIC_RELAXED)
#define ST(x, v)   __atomic_store_n(&(x), (v), __ATOMIC_RELAXED)
#define INC(x, k)  __atomic_store_n(&(x), __atomic_load_n(&(x), __ATOMIC_RELAXED) + (k), __ATOMIC_RELAXED)

/* ------------------------------------------------------------------ contrôle */
int mxl_rt_init(const mxl_rt_abi_t *a, int n_in, int n_out, mxl_rt_t **out)
{
    if (!a || !out || n_in < 0 || n_out < 0 || n_in > 4096 || n_out > 4096) return MXL_RT_E_ARG;
    *out = NULL;
    if (a->abi_tag != MXL_RT_ABI_TAG) return MXL_RT_E_ABI_TAG;
    unsigned v = ((unsigned)a->lib_major << 16) | a->lib_minor;
    if (v < ((unsigned)LIB_MAJOR_MIN << 16 | LIB_MINOR_MIN) ||
        v >= ((unsigned)LIB_MAJOR_MAX_EXCL << 16 | LIB_MINOR_MAX_EXCL))
        return MXL_RT_E_ABI_LIBVER;
    if (a->sizeof_buffer_slice != sizeof(mxl_rt_buf_t) || a->sizeof_wrapped_multi != sizeof(mxl_rt_multi_t) ||
        a->sizeof_mutable_multi != sizeof(mxl_rt_multi_t) || a->offset_stride != offsetof(mxl_rt_multi_t, stride) ||
        a->offset_count != offsetof(mxl_rt_multi_t, count))
        return MXL_RT_E_ABI_LAYOUT;
    if (!a->get_samples_nb || !a->open_samples || !a->commit_samples || !a->get_time) return MXL_RT_E_ARG;
    if (rt_guard_install() != 0) return MXL_RT_E_GUARD;

    mxl_rt_t *t = calloc(1, sizeof *t);
    if (!t) return MXL_RT_E_NOMEM;
    t->abi = *a;
    t->n_in = n_in;
    t->n_out = n_out;
    if (n_in && posix_memalign((void **)&t->in, 64, sizeof(in_slot_t) * (size_t)n_in)) { free(t); return MXL_RT_E_NOMEM; }
    if (n_out && posix_memalign((void **)&t->out, 64, sizeof(out_slot_t) * (size_t)n_out)) { free(t->in); free(t); return MXL_RT_E_NOMEM; }
    if (n_in) memset(t->in, 0, sizeof(in_slot_t) * (size_t)n_in);
    for (int i = 0; i < n_in; i++) t->in[i].st.slack_min = MXL_RT_NO_SLACK;
    if (n_out) memset(t->out, 0, sizeof(out_slot_t) * (size_t)n_out);
    *out = t;
    return MXL_RT_OK;
}

void mxl_rt_destroy(mxl_rt_t *t)
{
    if (!t) return;
    free(t->in);
    free(t->out);
    free(t);
}

static int quiesce(mxl_rt_t *t, int64_t timeout_ns)
{
    uint64_t b = __atomic_load_n(&t->busy, __ATOMIC_SEQ_CST);
    if (!(b & 1)) return MXL_RT_OK;
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    int64_t deadline = (int64_t)now.tv_sec * 1000000000LL + now.tv_nsec + (timeout_ns > 0 ? timeout_ns : 100000000LL);
    while (__atomic_load_n(&t->busy, __ATOMIC_SEQ_CST) == b) {
        clock_gettime(CLOCK_MONOTONIC, &now);
        if ((int64_t)now.tv_sec * 1000000000LL + now.tv_nsec > deadline) return MXL_RT_E_TIMEOUT;
        struct timespec d = {0, 20000};
        nanosleep(&d, NULL);
    }
    return MXL_RT_OK;
}

int mxl_rt_reg_in(mxl_rt_t *t, int slot, void *reader, int max_rows, size_t max_n, float *dst)
{
    if (!t || slot < 0 || slot >= t->n_in || !reader || max_rows < 1 || max_rows > MXL_RT_MAX_CH || !max_n || !dst)
        return MXL_RT_E_ARG;
    in_slot_t *s = &t->in[slot];
    uint32_t cur = __atomic_load_n(&s->st.state, __ATOMIC_SEQ_CST);
    if (cur == MXL_RT_ST_OK) return MXL_RT_E_BUSY;
    if (cur == MXL_RT_ST_FAULT) {
        int rc = quiesce(t, 0);
        if (rc) return rc;
    }
    s->reader = reader;
    s->dst = dst;
    s->max_n = max_n;
    s->max_rows = max_rows;
    ST(s->st.channels, 0);
    ST(s->st.last_err, 0);
    ST(s->st.miss_streak, 0);
    ST(s->st.slack_min, (int64_t)MXL_RT_NO_SLACK);
    INC(s->st.gen, 1);
    __atomic_store_n(&s->st.state, MXL_RT_ST_OK, __ATOMIC_RELEASE);
    return MXL_RT_OK;
}

int mxl_rt_reg_out(mxl_rt_t *t, int slot, void *writer, int channels)
{
    if (!t || slot < 0 || slot >= t->n_out || !writer || channels < 1 || channels > MXL_RT_MAX_CH) return MXL_RT_E_ARG;
    out_slot_t *s = &t->out[slot];
    uint32_t cur = __atomic_load_n(&s->st.state, __ATOMIC_SEQ_CST);
    if (cur == MXL_RT_ST_OK) return MXL_RT_E_BUSY;
    if (cur == MXL_RT_ST_FAULT) {
        int rc = quiesce(t, 0);
        if (rc) return rc;
    }
    s->writer = writer;
    ST(s->st.channels, (uint32_t)channels);
    ST(s->st.last_err, 0);
    ST(s->st.has_idx, 0);
    ST(s->st.next_idx, 0);
    INC(s->st.gen, 1);
    __atomic_store_n(&s->st.state, MXL_RT_ST_OK, __ATOMIC_RELEASE);
    return MXL_RT_OK;
}

int mxl_rt_unreg_in(mxl_rt_t *t, int slot, int64_t timeout_ns)
{
    if (!t || slot < 0 || slot >= t->n_in) return MXL_RT_E_ARG;
    __atomic_store_n(&t->in[slot].st.state, MXL_RT_ST_ABSENT, __ATOMIC_SEQ_CST);
    return quiesce(t, timeout_ns);
}

int mxl_rt_unreg_out(mxl_rt_t *t, int slot, int64_t timeout_ns)
{
    if (!t || slot < 0 || slot >= t->n_out) return MXL_RT_E_ARG;
    __atomic_store_n(&t->out[slot].st.state, MXL_RT_ST_ABSENT, __ATOMIC_SEQ_CST);
    return quiesce(t, timeout_ns);
}

const mxl_rt_in_stats_t *mxl_rt_in_stats(const mxl_rt_t *t, int slot)
{
    return (t && slot >= 0 && slot < t->n_in) ? &t->in[slot].st : NULL;
}

const mxl_rt_out_stats_t *mxl_rt_out_stats(const mxl_rt_t *t, int slot)
{
    return (t && slot >= 0 && slot < t->n_out) ? &t->out[slot].st : NULL;
}

uint64_t mxl_rt_busy(const mxl_rt_t *t) { return t ? __atomic_load_n(&t->busy, __ATOMIC_SEQ_CST) : 0; }
int mxl_rt_n_in(const mxl_rt_t *t) { return t ? t->n_in : 0; }
int mxl_rt_n_out(const mxl_rt_t *t) { return t ? t->n_out : 0; }

/* ------------------------------------------------------------------ fil audio */
static inline void enter(mxl_rt_t *t) { __atomic_fetch_add(&t->busy, 1, __ATOMIC_SEQ_CST); }
static inline void leave(mxl_rt_t *t) { __atomic_fetch_add(&t->busy, 1, __ATOMIC_SEQ_CST); }

static int fatal_lib_status(int st)
{
    return st == MXL_RT_LIB_FLOW_NOT_FOUND || st == MXL_RT_LIB_INVALID_READER || st == MXL_RT_LIB_FLOW_INVALID;
}

/* Appels libmxl GARDÉS (rt_guarded_call) : au banc contre la vraie libmxl 1.1.0, un flux tronqué sous le lecteur
 * fait fauter DANS mxlFlowReaderGetSamplesNonBlocking (tête d'anneau lue dans la mémoire mappée) — le processus
 * mourait. Lecture, ouverture et validation d'écriture de libmxl 1.1.0 ne tiennent ni verrou ni allocation
 * (vérifié dans PosixContinuousFlowReader::getSamplesImpl et PosixContinuousFlowWriter::openSamples / commit :
 * écritures en mémoire mappée et réveil futex seulement) : en sortir par saut n'en bloque aucune suite. Après une
 * faute, le lecteur ou l'écrivain est ABANDONNÉ (flux en faute) : le C ne l'appelle plus jamais. */
typedef struct { mxl_rt_t *t; void *h; uint64_t idx; size_t n; mxl_rt_multi_t *slc; } lib_call_t;

static int call_get(void *c) { lib_call_t *x = c; return x->t->abi.get_samples_nb(x->h, x->idx, x->n, x->slc); }
static int call_open(void *c) { lib_call_t *x = c; return x->t->abi.open_samples(x->h, x->idx, x->n, x->slc); }
static int call_commit(void *c) { lib_call_t *x = c; return x->t->abi.commit_samples(x->h); }
static int call_info(void *c) { lib_call_t *x = c; return x->t->abi.get_runtime_info(x->h, x->slc); }

/* Statut libmxl, ou MXL_RT_GUARDED_FAULT si l'appel a fauté (-1 de rt_guarded_call) / MXL_RT_GUARDED_NOGUARD. */
#define MXL_RT_GUARDED_FAULT  (-1000001)
#define MXL_RT_GUARDED_NOGUARD (-1000002)
static int guarded(int (*fn)(void *), lib_call_t *x)
{
    int st = 0, rc = rt_guarded_call(fn, x, &st);
    return rc == 0 ? st : (rc == -1 ? MXL_RT_GUARDED_FAULT : MXL_RT_GUARDED_NOGUARD);
}

static int in_fault(in_slot_t *s, int err, int lib_status, int mem)
{
    INC(s->st.errors, 1);
    if (mem) INC(s->st.faults, 1);
    ST(s->st.last_err, err);
    if (lib_status) ST(s->st.last_status, lib_status);
    ST(s->st.channels, 0);
    __atomic_store_n(&s->st.state, MXL_RT_ST_FAULT, __ATOMIC_RELEASE);
    return err;
}

static void slack_note(in_slot_t *s, int64_t v)
{
    ST(s->st.slack_last, v);
    int64_t cur = __atomic_load_n(&s->st.slack_min, __ATOMIC_RELAXED);
    while (v < cur && !__atomic_compare_exchange_n(&s->st.slack_min, &cur, v, 1, __ATOMIC_RELAXED, __ATOMIC_RELAXED)) {}
    INC(s->st.slack_n, 1);
}

int64_t mxl_rt_in_take_slack(mxl_rt_t *t, int slot)
{
    if (!t || slot < 0 || slot >= t->n_in) return MXL_RT_NO_SLACK;
    return __atomic_exchange_n(&t->in[slot].st.slack_min, (int64_t)MXL_RT_NO_SLACK, __ATOMIC_RELAXED);
}

static int in_miss(in_slot_t *s)
{
    INC(s->st.misses, 1);
    INC(s->st.miss_streak, 1);
    ST(s->st.last_err, MXL_RT_E_MISS);
    return MXL_RT_E_MISS;
}

static int read_core(mxl_rt_t *t, in_slot_t *s, uint64_t start, size_t n, uint64_t now_ns, float *dst, int rows_cap)
{
    if (__atomic_load_n(&s->st.state, __ATOMIC_ACQUIRE) != MXL_RT_ST_OK) return MXL_RT_E_NOT_ACTIVE;
    if (!n || !dst || rows_cap < 1) { ST(s->st.last_err, MXL_RT_E_ARG); return MXL_RT_E_ARG; }
    if (t->abi.get_runtime_info) {                   /* avance de la source, AVANT la lecture (la tête peut bouger après) */
        uint64_t info[8] = {0};
        lib_call_t li = { t, s->reader, 0, 0, (mxl_rt_multi_t *)(void *)info };
        int si = guarded(call_info, &li);
        if (si == MXL_RT_GUARDED_FAULT) return in_fault(s, MXL_RT_E_FAULT, 0, 1);
        if (si == MXL_RT_LIB_OK && info[0] != UINT64_MAX)
            slack_note(s, (int64_t)(info[0] - (start + n)));
    }
    mxl_rt_multi_t slc;
    memset(&slc, 0, sizeof slc);
    /* ONE-PAST-THE-END : l'API rend [index - n, index) ; pour [start, start + n) on passe start + n. */
    lib_call_t lc = { t, s->reader, start + n, n, &slc };
    int st = guarded(call_get, &lc);
    if (st == MXL_RT_GUARDED_FAULT) return in_fault(s, MXL_RT_E_FAULT, 0, 1);
    if (st == MXL_RT_GUARDED_NOGUARD) return in_fault(s, MXL_RT_E_GUARD, 0, 0);
    if (st != MXL_RT_LIB_OK) {
        ST(s->st.last_status, st);
        if (fatal_lib_status(st)) return in_fault(s, MXL_RT_E_LIB, st, 0);
        return in_miss(s);
    }
    size_t ch = slc.count;
    if (ch < 1 || ch > (size_t)MXL_RT_MAX_CH || slc.base.fragments[0].size % 4 || slc.base.fragments[1].size % 4 ||
        slc.base.fragments[0].size + slc.base.fragments[1].size != n * 4 ||
        (slc.base.fragments[0].size && !slc.base.fragments[0].pointer) ||
        (slc.base.fragments[1].size && !slc.base.fragments[1].pointer))
        return in_fault(s, MXL_RT_E_LAYOUT, 0, 0);
    if (ch > (size_t)rows_cap) return in_fault(s, MXL_RT_E_WIDTH, 0, 0);
    for (size_t c = 0; c < ch; c++) {
        size_t pos = 0;
        for (int f = 0; f < 2; f++) {
            size_t bytes = slc.base.fragments[f].size;
            if (!bytes) continue;
            const char *src = (const char *)slc.base.fragments[f].pointer + c * slc.stride;
            int rc = rt_guarded_copy(dst + c * n + pos, src, bytes);
            if (rc == -1) return in_fault(s, MXL_RT_E_FAULT, 0, 1);
            if (rc != 0) return in_fault(s, MXL_RT_E_GUARD, 0, 0);
            pos += bytes / 4;
        }
    }
    INC(s->st.reads, 1);
    ST(s->st.miss_streak, 0);
    ST(s->st.channels, (uint32_t)ch);
    if (now_ns) ST(s->st.last_ok_ns, now_ns);
    return (int)ch;
}

int64_t mxl_rt_in_head(mxl_rt_t *t, int slot)
{
    if (!t || slot < 0 || slot >= t->n_in || !t->abi.get_runtime_info) return -1;
    in_slot_t *s = &t->in[slot];
    enter(t);
    int64_t head = -1;
    if (__atomic_load_n(&s->st.state, __ATOMIC_ACQUIRE) == MXL_RT_ST_OK) {
        uint64_t info[8] = {0};
        lib_call_t li = { t, s->reader, 0, 0, (mxl_rt_multi_t *)(void *)info };
        int si = guarded(call_info, &li);
        if (si == MXL_RT_GUARDED_FAULT) in_fault(s, MXL_RT_E_FAULT, 0, 1);
        else if (si == MXL_RT_LIB_OK && info[0] != UINT64_MAX && info[0] <= (uint64_t)INT64_MAX) head = (int64_t)info[0];
    }
    leave(t);
    return head;
}

int mxl_rt_read_in(mxl_rt_t *t, int slot, uint64_t start, size_t n, uint64_t now_ns, float *dst2, int rows_cap)
{
    if (!t || slot < 0 || slot >= t->n_in) return MXL_RT_E_ARG;
    enter(t);
    int rc = read_core(t, &t->in[slot], start, n, now_ns, dst2, rows_cap);
    leave(t);
    return rc;
}

int mxl_rt_read_all(mxl_rt_t *t, uint64_t start, size_t n, uint64_t now_ns, float **fp, int32_t *fr)
{
    if (!t || !fp || !fr) return MXL_RT_E_ARG;
    int got = 0;
    enter(t);
    for (int i = 0; i < t->n_in; i++) {
        in_slot_t *s = &t->in[i];
        fp[i] = NULL;
        fr[i] = 0;
        if (__atomic_load_n(&s->st.state, __ATOMIC_ACQUIRE) != MXL_RT_ST_OK) continue;
        if (n > s->max_n) { ST(s->st.last_err, MXL_RT_E_ARG); in_miss(s); continue; }
        int rc = read_core(t, s, start, n, now_ns, s->dst, s->max_rows);
        if (rc > 0) { fp[i] = s->dst; fr[i] = rc; got++; }
    }
    leave(t);
    return got;
}

/* ---- écriture ---- */
static int out_fault(out_slot_t *s, int err, int lib_status, int mem, size_t dropped)
{
    INC(s->st.errors, 1);
    if (mem) INC(s->st.faults, 1);
    INC(s->st.dropped, dropped);
    ST(s->st.last_err, err);
    if (lib_status) ST(s->st.last_status, lib_status);
    ST(s->st.has_idx, 0);                    /* OutPort.close() : next_idx = None */
    __atomic_store_n(&s->st.state, MXL_RT_ST_FAULT, __ATOMIC_RELEASE);
    return err;
}

/* Un morceau de k échantillons à next_idx (équivalent d'OutPort._write). 0 ou erreur (flux mis en faute). */
static int out_write(mxl_rt_t *t, out_slot_t *s, const float *data, size_t ld, size_t k, uint64_t now_ns)
{
    size_t ch = LD(s->st.channels);
    mxl_rt_multi_t slc;
    memset(&slc, 0, sizeof slc);
    uint64_t idx = LD(s->st.next_idx);
    /* ONE-PAST-THE-END : OpenSamples(index = tête) écrit [index - k, index) ; pour [idx, idx + k) : idx + k. */
    lib_call_t lc = { t, s->writer, idx + k, k, &slc };
    int st = guarded(call_open, &lc);
    if (st == MXL_RT_GUARDED_FAULT) return out_fault(s, MXL_RT_E_FAULT, 0, 1, k);
    if (st == MXL_RT_GUARDED_NOGUARD) return out_fault(s, MXL_RT_E_GUARD, 0, 0, k);
    if (st != MXL_RT_LIB_OK) return out_fault(s, MXL_RT_E_LIB, st, 0, k);
    int bad = slc.count != ch || slc.base.fragments[0].size % 4 || slc.base.fragments[1].size % 4 ||
              slc.base.fragments[0].size + slc.base.fragments[1].size != k * 4 ||
              (slc.base.fragments[0].size && !slc.base.fragments[0].pointer) ||
              (slc.base.fragments[1].size && !slc.base.fragments[1].pointer);
    if (bad) {
        if (t->abi.cancel_samples) t->abi.cancel_samples(s->writer);
        return out_fault(s, MXL_RT_E_LAYOUT, 0, 0, k);
    }
    for (size_t c = 0; c < ch; c++) {
        size_t pos = 0;
        for (int f = 0; f < 2; f++) {
            size_t bytes = slc.base.fragments[f].size;
            if (!bytes) continue;
            char *d = (char *)slc.base.fragments[f].pointer + c * slc.stride;
            int rc = rt_guarded_copy(d, data + c * ld + pos, bytes);
            if (rc != 0) {
                if (t->abi.cancel_samples) t->abi.cancel_samples(s->writer);
                return out_fault(s, rc == -1 ? MXL_RT_E_FAULT : MXL_RT_E_GUARD, 0, rc == -1, k);
            }
            pos += bytes / 4;
        }
    }
    st = guarded(call_commit, &lc);
    if (st == MXL_RT_GUARDED_FAULT) return out_fault(s, MXL_RT_E_FAULT, 0, 1, k);
    if (st == MXL_RT_GUARDED_NOGUARD) return out_fault(s, MXL_RT_E_GUARD, 0, 0, k);
    if (st != MXL_RT_LIB_OK) return out_fault(s, MXL_RT_E_LIB, st, 0, k);
    ST(s->st.next_idx, idx + k);
    INC(s->st.written, k);
    if (now_ns) ST(s->st.last_write_ns, now_ns);
    return 0;
}

int mxl_rt_put(mxl_rt_t *t, int slot, uint64_t start, uint64_t now_ns, const float *data, int rows, size_t ld, size_t n)
{
    if (!t || slot < 0 || slot >= t->n_out || !data || rows < 1) return MXL_RT_E_ARG;
    out_slot_t *s = &t->out[slot];
    int ret = 0;
    enter(t);
    if (__atomic_load_n(&s->st.state, __ATOMIC_ACQUIRE) != MXL_RT_ST_OK) {
        INC(s->st.dropped, n);               /* pas de flux : perdu mais COMPTÉ (cf. OutPort._write sans writer) */
        ret = MXL_RT_E_NOT_ACTIVE;
        goto done;
    }
    if ((uint32_t)rows != LD(s->st.channels)) {
        INC(s->st.dropped, n);
        ST(s->st.last_err, MXL_RT_E_WIDTH);
        ret = MXL_RT_E_WIDTH;
        goto done;
    }
    if (!n) goto done;
    if (!LD(s->st.has_idx)) { ST(s->st.next_idx, start); ST(s->st.has_idx, 1); }
    int64_t gap = (int64_t)(start - LD(s->st.next_idx));
    if (gap > 0) {
        if (gap <= MXL_RT_MAX_FILL) {
            int64_t left = gap;
            while (left > 0) {
                size_t k = left < MXL_RT_FILL_STEP ? (size_t)left : (size_t)MXL_RT_FILL_STEP;
                ret = out_write(t, s, zeros, 0, k, now_ns);   /* ld = 0 : la même ligne de zéros pour chaque canal */
                if (ret) goto done;                           /* écriture en faute : le reste est abandonné, comme OutPort.put */
                left -= (int64_t)k;
            }
            INC(s->st.filled, (uint64_t)gap);
        } else {
            INC(s->st.jumps, 1);
            ST(s->st.next_idx, start);
        }
    } else if (gap < 0) {
        size_t drop = (uint64_t)(-gap) < n ? (size_t)(-gap) : n;
        INC(s->st.dropped, drop);
        data += drop;
        n -= drop;
        if (!n) goto done;
    }
    ret = out_write(t, s, data, ld, n, now_ns);
done:
    leave(t);
    return ret;
}
