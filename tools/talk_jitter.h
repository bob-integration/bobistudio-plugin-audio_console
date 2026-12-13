// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* talk_jitter.h — tampon de gigue de l'ORDRE WEB en C (port de `TalkJitter`, src/mxl_io.py).
 *
 * Deux fils, un écrivain / un lecteur :
 *   - fil HTTP  : talk_jitter_put()  (seul producteur de l'anneau d'arrivée) ;
 *   - fil audio : talk_jitter_pull() (seul consommateur ; possède TOUT l'état de la machine).
 * Voir talk_jitter.c pour la répartition précise et sa justification.
 * Le temps est injecté en nanosecondes (horloge monotone de l'appelant), jamais lu ici.
 */
#ifndef TALK_JITTER_H
#define TALK_JITTER_H
#include <stddef.h>
#include <stdint.h>

/* Constantes : MIROIR de TALK_* de src/mxl_io.py (le test les compare). */
#define TALK_FS 48000
#define TALK_TARGET_MS 60.0
#define TALK_MAX_MS 250.0
#define TALK_TIMEOUT_MS 200.0
#define TALK_MIN_FRAMES 240
#define TALK_MAX_FRAMES 4800
#define TALK_TRIM_MARGIN_MS 30.0
#define TALK_TRIM_DWELL_MS 100.0
#define TALK_TRIM_MS 10.0
#define TALK_XFADE 48
#define TALK_RESYNC_SEQ 1000

#define TALK_ABI 1

/* Codes de retour de talk_jitter_put (Python : True / False). */
#define TALK_PUT_OK 1
#define TALK_PUT_REJECTED 0     /* taille hors 240..4800 trames (compteur `rejected`) */
#define TALK_PUT_RING_FULL (-1) /* anneau d'arrivée plein : le fil audio ne tire plus (compteur `ring_full`) */

typedef struct talk_jitter talk_jitter_t;

/* Instantané des compteurs (lisible depuis n'importe quel fil, valeurs relâchées). `buffer_samples`,
 * `playing`, `last_seq` et `active` reflètent l'état au dernier talk_jitter_pull. */
typedef struct {
    uint64_t packets, underruns, overflows, lost, late, resyncs, rejected, trims;
    uint64_t ring_full;          /* ABSENT du Python : paquets refusés faute de place dans l'anneau */
    int64_t last_seq;
    int32_t has_last_seq;
    int32_t playing;
    int32_t buffer_samples;
    int32_t active;              /* dernier paquet reçu il y a <= timeout, à l'instant `now_ns` demandé */
} talk_jitter_stats_t;

int talk_jitter_abi_version(void);
size_t talk_jitter_sizeof(void);

/* Initialisation. talk_jitter_create est la SEULE fonction qui alloue (une fois). Retourne 0 / non NULL,
 * ou -1 / NULL si les durées sortent de ce que le dimensionnement fixe peut contenir (max_ms > TALK_MAX_MS,
 * target > max). talk_jitter_init travaille sur une mémoire fournie (alignée sur 8 octets, talk_jitter_sizeof). */
int talk_jitter_init(talk_jitter_t *tj, double target_ms, double max_ms, double timeout_ms);
talk_jitter_t *talk_jitter_create(double target_ms, double max_ms, double timeout_ms);
void talk_jitter_destroy(talk_jitter_t *tj);

/* FIL HTTP. n_frames int16 mono. Ne bloque jamais, n'alloue jamais. `now_ns` = instant de réception. */
int talk_jitter_put(talk_jitter_t *tj, int64_t seq, const int16_t *samples, int n_frames, int64_t now_ns);

/* FIL AUDIO. Écrit toujours exactement n floats (silence si inactif). Ne bloque jamais, n'alloue jamais. */
void talk_jitter_pull(talk_jitter_t *tj, float *out, int n, int64_t now_ns);

/* Lecture des compteurs, tout fil. */
void talk_jitter_stats(talk_jitter_t *tj, talk_jitter_stats_t *st, int64_t now_ns);
/* Remise à zéro des compteurs (pas de l'état) : à appeler depuis le fil audio, ou tampon au repos. */
void talk_jitter_reset_counters(talk_jitter_t *tj);

#endif
