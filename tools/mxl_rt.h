// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/*
 * mxl_rt.h — E/S MXL du futur fil audio C (étape 4 de docs/chantiers/CONSOLE_FIL_AUDIO_C.md).
 *
 * MODULE ISOLÉ : pas encore branché au moteur. Aucun objet Python, aucune allocation, aucun verrou
 * dans les fonctions du FIL AUDIO (`mxl_rt_read_all`, `mxl_rt_read_in`, `mxl_rt_put`).
 *
 * RÔLES
 *   Python (fil de contrôle) : ouvre lecteurs et écrivains avec bobimxl, INCHANGÉ ; enregistre leurs
 *     POINTEURS (handles libmxl) ; les ré-enregistre après une faute (réouverture, paliers, recréation :
 *     toute la politique reste dans mxl_io.py). Il fournit aussi les pointeurs des fonctions de libmxl,
 *     résolus par dlsym dans la libmxl DÉJÀ chargée (jamais une seconde copie).
 *   Fil audio (C) : lit des tranches [start, start+n) dés-entrelacées en (canaux, n) float32, écrit les
 *     sorties à leur index, publie des compteurs. Une erreur ou une faute mémoire met le flux « en
 *     faute » ; le C cesse de l'utiliser jusqu'à ce que Python le ré-enregistre.
 *
 * PROTOCOLE D'ENREGISTREMENT À GÉNÉRATION (aucun verrou côté fil audio)
 *   Un seul fil audio appelle les fonctions « fil audio ». Chaque appel est encadré par `busy++`
 *   (impair = dans un appel) puis `busy++` (pair = quiescent), en seq_cst. Chaque flux a un mot d'état
 *   atomique ABSENT / OK / FAULT, et une génération `gen` incrémentée à CHAQUE enregistrement.
 *     enregistrer : le flux doit être ABSENT ou FAULT (sinon MXL_RT_E_BUSY). Si FAULT, attente de
 *       quiescence (le fil audio peut finir l'appel qui a posé la faute : il touche encore l'ancien
 *       handle) ; puis les champs sont écrits pendant que l'état n'est PAS « OK » (le fil audio les
 *       ignore) ; `gen++` ; enfin état := OK en store-release. Le fil audio ne voit jamais un flux à
 *       moitié rempli.
 *     retirer : état := ABSENT (seq_cst), puis attente de quiescence : si `busy` était impair, on attend
 *       qu'il change. Retour 0 = le fil audio n'utilise PLUS l'ancien handle, Python peut le fermer ;
 *       MXL_RT_E_TIMEOUT = NE PAS fermer (un appel est encore en cours). Même schéma (Dekker) que la
 *       bascule de plan de l'étape 5.
 *   Les compteurs sont CUMULÉS à travers les ré-enregistrements ; `gen` dit de quelle ouverture parle
 *   la lecture instantanée (état, miss_streak, dernier code). L'index d'écriture d'une sortie
 *   (`next_idx`) repart à zéro à chaque enregistrement : comme `OutPort.close()` puis réouverture.
 *
 * ÉTAT PUBLIÉ (lisible par Python sans verrou)
 *   `mxl_rt_in_stats` / `mxl_rt_out_stats` rendent un pointeur sur une structure de mots 32/64 bits
 *   alignés, écrits en atomiques relaxés par le fil audio. Python les lit par ctypes (chargement
 *   aligné = atomique sur x86-64 et arm64). Les valeurs ne sont pas cohérentes ENTRE elles à l'instant
 *   près : ce sont des compteurs, pas un instantané transactionnel.
 *
 * ABI DE libmxl
 *   `mxl_rt_init` REFUSE (code d'erreur, rien n'est créé) : étiquette d'ABI de CE module différente,
 *   version de libmxl hors de [1.1.0, 1.2.0), tailles ou décalages des structures de tranches différents
 *   de ceux que ce C a compilés, pointeur de fonction obligatoire nul, ou garde SIGBUS non installée /
 *   déplacée. Le contrôle se fait sur ce que Python déclare avoir MESURÉ par ctypes (ctypes.sizeof,
 *   mxlGetVersion) : une libmxl dont les signatures bougent doit changer ces valeurs, jamais un appel
 *   sur une signature inconnue.
 *
 * LIMITES
 *   (1) rt_guard ne protège que NOS copies ; une faute dans libmxl lui-même (ses lectures d'en-tête,
 *   mxlFlowReaderGetSamplesNonBlocking) n'est pas gardée.  (2) Un seul fil audio.  (3) Le fil de
 *   contrôle ne retire/enregistre pas le MÊME flux depuis deux fils à la fois.
 *
 * COMPILATION : -Wall -Wextra -Werror. -DMXL_RT_EXTERNAL_GUARD si une AUTRE unité de la même
 * bibliothèque définit RT_GUARD_IMPLEMENTATION (rt_guard.h : une seule unité).
 */
#ifndef MXL_RT_H
#define MXL_RT_H

#include <stddef.h>
#include <stdint.h>

#define MXL_RT_ABI_TAG 2u          /* version de la structure mxl_rt_abi_t et des stats ci-dessous (2 : avance des lectures, 2026-10-28) */
#define MXL_RT_NO_SLACK INT64_MAX  /* slack_min sans mesure dans la fenêtre */

#define MXL_RT_OK            0
#define MXL_RT_E_ABI_TAG    -1     /* étiquette d'ABI du module différente */
#define MXL_RT_E_ABI_LIBVER -2     /* version de libmxl non supportée */
#define MXL_RT_E_ABI_LAYOUT -3     /* taille/décalage de structure de tranche différent */
#define MXL_RT_E_ARG        -4     /* argument invalide (indice, pointeur nul, taille) */
#define MXL_RT_E_BUSY       -5     /* flux déjà actif : le retirer d'abord */
#define MXL_RT_E_TIMEOUT    -6     /* quiescence non atteinte : ne PAS fermer l'ancien handle */
#define MXL_RT_E_GUARD      -7     /* garde SIGBUS absente ou déplacée */
#define MXL_RT_E_NOT_ACTIVE -8     /* flux absent ou en faute */
#define MXL_RT_E_FAULT      -9     /* faute mémoire pendant la copie (flux mis en faute) */
#define MXL_RT_E_LIB        -10    /* libmxl a refusé (statut dans last_status) */
#define MXL_RT_E_LAYOUT     -11    /* tranche rendue incohérente (taille, nombre de canaux) */
#define MXL_RT_E_WIDTH      -12    /* nombre de canaux inattendu */
#define MXL_RT_E_MISS       -13    /* lecture sans donnée (trop tôt / trop tard) : pas une faute */
#define MXL_RT_E_NOMEM      -14

/* états d'un flux */
#define MXL_RT_ST_ABSENT 0u
#define MXL_RT_ST_OK     1u
#define MXL_RT_ST_FAULT  2u

#define MXL_RT_MAX_FILL   9600     /* trou comblé de silence jusqu'à 200 ms, saut franc au-delà (mxl_io.MAX_FILL) */
#define MXL_RT_FILL_STEP  480      /* silence écrit par morceaux (mxl_io.FILL_STEP) */
#define MXL_RT_MAX_CH     64

/* Statuts libmxl (mxl.h, enum mxlStatus de la 1.1.x) dont le C se sert. */
#define MXL_RT_LIB_OK              0
#define MXL_RT_LIB_FLOW_NOT_FOUND  2
#define MXL_RT_LIB_TOO_LATE        3
#define MXL_RT_LIB_TOO_EARLY       4
#define MXL_RT_LIB_INVALID_READER  5
#define MXL_RT_LIB_FLOW_INVALID    11

/* Mêmes dispositions que les structures ctypes de bobimxl (mxlWrappedMultiBufferSlice…). */
typedef struct { void *pointer; size_t size; } mxl_rt_buf_t;
typedef struct { mxl_rt_buf_t fragments[2]; } mxl_rt_wrapped_t;                         /* [0] contigu, [1] après le tour d'anneau */
typedef struct { mxl_rt_wrapped_t base; size_t stride; size_t count; } mxl_rt_multi_t;  /* stride = octets entre canaux, count = canaux */

typedef int (*mxl_rt_get_samples_fn)(void *reader, uint64_t index, size_t count, mxl_rt_multi_t *out);
typedef int (*mxl_rt_open_samples_fn)(void *writer, uint64_t index, size_t count, mxl_rt_multi_t *out);
typedef int (*mxl_rt_commit_fn)(void *writer);
typedef int (*mxl_rt_cancel_fn)(void *writer);        /* facultatif (NULL toléré) */
typedef uint64_t (*mxl_rt_time_fn)(void);
/* mxlFlowReaderGetRuntimeInfo : `info` = mxlFlowRuntimeInfo (64 octets), headIndex (uint64, ONE-PAST-THE-END) en tête. */
typedef int (*mxl_rt_runtime_info_fn)(void *reader, void *info);

/* Ce que Python déclare à mxl_rt_init. */
typedef struct {
    uint32_t abi_tag;                   /* MXL_RT_ABI_TAG */
    uint16_t lib_major, lib_minor, lib_bugfix;   /* mxlGetVersion() de la libmxl chargée */
    uint16_t pad;
    uint32_t sizeof_buffer_slice;       /* ctypes.sizeof(mxlBufferSlice) */
    uint32_t sizeof_wrapped_multi;      /* ctypes.sizeof(mxlWrappedMultiBufferSlice) */
    uint32_t sizeof_mutable_multi;      /* ctypes.sizeof(mxlMutableWrappedMultiBufferSlice) */
    uint32_t offset_stride;             /* mxlWrappedMultiBufferSlice.stride.offset */
    uint32_t offset_count;              /* mxlWrappedMultiBufferSlice.count.offset */
    uint32_t pad2;
    mxl_rt_get_samples_fn   get_samples_nb;   /* mxlFlowReaderGetSamplesNonBlocking */
    mxl_rt_open_samples_fn  open_samples;     /* mxlFlowWriterOpenSamples */
    mxl_rt_commit_fn        commit_samples;   /* mxlFlowWriterCommitSamples */
    mxl_rt_cancel_fn        cancel_samples;   /* mxlFlowWriterCancelSamples (optionnel) */
    mxl_rt_time_fn          get_time;         /* mxlGetTime */
    mxl_rt_runtime_info_fn  get_runtime_info; /* mxlFlowReaderGetRuntimeInfo (optionnel : NULL = avance non mesurée) */
} mxl_rt_abi_t;

/* Stats d'un flux d'ENTRÉE. Tous les mots sont 32/64 bits alignés. */
typedef struct {
    uint32_t state;          /* MXL_RT_ST_* */
    uint32_t gen;            /* enregistrements faits sur ce flux */
    uint32_t channels;       /* largeur vue à la dernière lecture réussie */
    int32_t  last_err;       /* dernier MXL_RT_E_* (0 = aucun) */
    int32_t  last_status;    /* dernier statut libmxl non nul */
    uint32_t pad;
    uint64_t reads;          /* lectures complètes réussies */
    uint64_t misses;         /* lectures sans donnée (trop tôt / trop tard) d un flux OK ; un flux absent ou en faute ne compte pas */
    uint64_t errors;         /* erreurs ayant mis le flux en faute */
    uint64_t faults;         /* dont fautes mémoire (SIGBUS gardé) */
    uint64_t miss_streak;    /* manques consécutifs depuis la dernière lecture réussie */
    uint64_t last_ok_ns;     /* now_ns passé à la dernière lecture réussie */
    /* AVANCE de la source sur la lecture (2026-10-28) : head − (start + n), en échantillons, mesurée à CHAQUE lecture,
     * réussie ou non. Négative = les échantillons demandés ne sont pas encore écrits (source en retard sur le point de
     * lecture). slack_min = la plus petite depuis le dernier mxl_rt_in_take_slack (MXL_RT_NO_SLACK : aucune mesure). */
    int64_t  slack_last;
    int64_t  slack_min;
    uint64_t slack_n;        /* mesures depuis l'enregistrement */
} mxl_rt_in_stats_t;

typedef struct {
    uint32_t state;
    uint32_t gen;
    uint32_t channels;
    int32_t  last_err;
    int32_t  last_status;
    uint32_t has_idx;        /* 1 si next_idx est valide */
    uint64_t next_idx;       /* index du prochain échantillon à écrire */
    uint64_t written;        /* échantillons écrits (comblés compris, comme OutPort.written) */
    uint64_t filled;         /* échantillons de silence posés sur un trou */
    uint64_t dropped;        /* jetés : recouvrement, erreur, flux non actif, largeur */
    uint64_t jumps;          /* sauts francs au-delà de MXL_RT_MAX_FILL */
    uint64_t errors;
    uint64_t faults;
    uint64_t last_write_ns;  /* now_ns de la dernière écriture réussie */
} mxl_rt_out_stats_t;

typedef struct mxl_rt mxl_rt_t;

/* ---- contrôle (Python) ---- */
/* Crée la table (UNE allocation, ici). 0 ou MXL_RT_E_*. Installe (idempotent) la garde SIGBUS : à appeler APRÈS faulthandler.enable(). */
int mxl_rt_init(const mxl_rt_abi_t *abi, int n_in, int n_out, mxl_rt_t **out);
void mxl_rt_destroy(mxl_rt_t *t);   /* le fil audio doit être arrêté */

/* Enregistre un lecteur. `dst` : tampon appartenant à l'appelant, max_rows * max_n floats, qui reçoit
 * les lectures en (canaux, n) contigu et vit tant que le flux est enregistré. */
int mxl_rt_reg_in(mxl_rt_t *t, int slot, void *reader, int max_rows, size_t max_n, float *dst);
int mxl_rt_reg_out(mxl_rt_t *t, int slot, void *writer, int channels);
/* Retire (voir protocole). timeout_ns <= 0 : 100 ms. */
int mxl_rt_unreg_in(mxl_rt_t *t, int slot, int64_t timeout_ns);
int mxl_rt_unreg_out(mxl_rt_t *t, int slot, int64_t timeout_ns);

const mxl_rt_in_stats_t *mxl_rt_in_stats(const mxl_rt_t *t, int slot);
const mxl_rt_out_stats_t *mxl_rt_out_stats(const mxl_rt_t *t, int slot);
uint64_t mxl_rt_busy(const mxl_rt_t *t);        /* compteur de quiescence (diagnostic) */
int mxl_rt_n_in(const mxl_rt_t *t);
/* Rend la plus petite avance depuis l'appel précédent (MXL_RT_NO_SLACK si aucune) et rouvre la fenêtre. */
int64_t mxl_rt_in_take_slack(mxl_rt_t *t, int slot);
int mxl_rt_n_out(const mxl_rt_t *t);

/* ---- FIL AUDIO : sans allocation ni verrou ---- */
/* Lit [start, start+n) de CHAQUE entrée OK. fp[i] = tampon (rows × n, ligne = canal) et fr[i] = rows,
 * ou fp[i] = NULL et fr[i] = 0 (manque / absent / faute) : le format de dsp_plan_run. Les tableaux ont
 * n_in cases. Retour : nombre d'entrées lues. now_ns : horodatage de publication (0 = aucun). */
int mxl_rt_read_all(mxl_rt_t *t, uint64_t start, size_t n, uint64_t now_ns, float **fp, int32_t *fr);
/* Une seule entrée, vers dst2 (rows_cap × n) ; rend le nombre de canaux (>0), ou MXL_RT_E_MISS /
 * MXL_RT_E_NOT_ACTIVE / MXL_RT_E_FAULT / MXL_RT_E_LIB / MXL_RT_E_LAYOUT / MXL_RT_E_WIDTH. */
int mxl_rt_read_in(mxl_rt_t *t, int slot, uint64_t start, size_t n, uint64_t now_ns, float *dst2, int rows_cap);
/* Tête d'écriture de l'entrée (index one-past-the-end du dernier échantillon publié), ou -1 (inconnue, entrée pas OK,
 * faute). Pour le mode « au fil de l'eau » des groupes de calage (audio_rt.c). */
int64_t mxl_rt_in_head(mxl_rt_t *t, int slot);
/* Écrit data (rows lignes de n floats, `ld` floats entre lignes) dont le premier échantillon a l'index
 * `start` — même logique que mxl_io.OutPort.put. Rend 0 ou le dernier MXL_RT_E_* rencontré. */
int mxl_rt_put(mxl_rt_t *t, int slot, uint64_t start, uint64_t now_ns, const float *data, int rows, size_t ld, size_t n);

#endif
