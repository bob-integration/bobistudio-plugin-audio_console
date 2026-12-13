// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* rt_rings.h — trois échanges du futur fil audio C, ISOLÉS (pas encore branchés au moteur).
 * Étape 3 de docs/chantiers/CONSOLE_FIL_AUDIO_C.md. Voir rt_rings.c pour la conception et ses justifications.
 *
 *   1. ÉCOUTE WEB   rt_listen_*  : fil audio (seul écrivain) -> N lecteurs Python (fils HTTP)
 *   2. CLIPS VOCAUX rt_voice_*   : Python dépose un clip float32 mono, le fil audio le lit en boucle
 *   3. VU-MÈTRES    rt_meter_*   : le fil audio publie une zone de doubles, Python la lit sans la voir déchirée
 *
 * Règles communes : aucune allocation après l'initialisation (les `create` sont la SEULE allocation, une fois),
 * aucun verrou, aucune attente côté fil audio, atomiques C11.
 */
#ifndef RT_RINGS_H
#define RT_RINGS_H
#include <stddef.h>
#include <stdint.h>

#define RT_RINGS_ABI 1
int rt_rings_abi_version(void);

/* ───────────────────────────── 1. écoute web ───────────────────────────── */
/* Miroir de CHUNK_FRAMES / MAX_LISTENERS / CLIENT_QUEUE de src/mxl_io.py (le test les compare). */
#define RT_LISTEN_CHUNK 480
#define RT_LISTEN_MAX_CLIENTS 4
#define RT_LISTEN_QUEUE 100
#define RT_LISTEN_CAP 128   /* cases de l'anneau (puissance de 2, > RT_LISTEN_QUEUE) */

typedef struct rt_listen rt_listen_t;
typedef struct {
    uint64_t chunks;        /* morceaux de 10 ms produits depuis la création */
    uint64_t dropped;       /* morceaux perdus par des clients lents (cumul, clients partis compris) */
    int32_t clients, max;
} rt_listen_stats_t;

rt_listen_t *rt_listen_create(void);
void rt_listen_destroy(rt_listen_t *h);

/* FIL AUDIO (seul écrivain). blk : float32 (width 1|2, n) contigu par rangée. Sans client : ne fait rien.
 * Jamais bloquant, n'alloue pas. */
void rt_listen_push(rt_listen_t *h, const float *blk, int width, int n);

/* FILS DE CONTRÔLE. open : indice de client (0..MAX-1) au bord vif, ou -1 s'il y a déjà RT_LISTEN_MAX_CLIENTS
 * écouteurs. Le contrôle sérialise open/close entre eux (verrou Python), le fil audio n'en dépend pas. */
int rt_listen_open(rt_listen_t *h, int mono);
void rt_listen_close(rt_listen_t *h, int client);
/* Copie le plus ancien morceau disponible du client dans out (1920 octets stéréo, 960 mono = 480 int16 par
 * canal, entrelacés) : renvoie le nombre d'octets, ou 0 s'il n'y en a pas (non bloquant ; Python attend).
 * Si le client a plus de RT_LISTEN_QUEUE morceaux de retard, les plus anciens sont sautés ET comptés. */
int rt_listen_read(rt_listen_t *h, int client, void *out);
uint64_t rt_listen_client_dropped(rt_listen_t *h, int client);
void rt_listen_stats(rt_listen_t *h, rt_listen_stats_t *st);

/* Conversion de référence (float32 -> int16, arrondi au plus proche pair, saturé) : miroir de to_pcm16. */
void rt_to_pcm16(const float *x, int16_t *y, int n);

/* ───────────────────────────── 2. clips d'identification vocale ───────────────────────────── */
typedef struct rt_voice rt_voice_t;
rt_voice_t *rt_voice_create(void);
void rt_voice_destroy(rt_voice_t *v);

/* PYTHON. Remplace le clip (clip == NULL ou n <= 0 : le retire). Le tampon appartient à Python et doit rester
 * valide et IMMUABLE tant que rt_voice_acked(v) < la valeur rendue. Renvoie le numéro de remplacement (>= 1),
 * ou 0 si le remplacement précédent n'est pas encore accusé (réessayer plus tard : jamais bloquant). */
uint32_t rt_voice_set(rt_voice_t *v, const float *clip, int32_t n);
uint32_t rt_voice_acked(rt_voice_t *v);
/* FIL AUDIO. Prend acte d'un remplacement (à appeler à chaque bloc même sans lecture, pour accuser). */
void rt_voice_poll(rt_voice_t *v);
/* FIL AUDIO. Bloc suivant du clip en boucle, multiplié par db_lin(level_db). 1 si écrit, 0 = pas de clip
 * (silence, la position n'avance pas). Appelle rt_voice_poll. */
int rt_voice_block(rt_voice_t *v, float *out, int n, double level_db);
double rt_db_lin(double db);       /* miroir de engine.db_lin */

/* ───────────────────────────── 3. vu-mètres ───────────────────────────── */
typedef struct rt_meter rt_meter_t;
/* n doubles ; mask (n octets, peut être NULL = tout) : 1 = remis à zéro par une collecte, 0 = conservé
 * (ex. drapeau « over » verrouillé). mask est copié. */
rt_meter_t *rt_meter_create(int n, const uint8_t *mask);
void rt_meter_destroy(rt_meter_t *m);
/* FIL AUDIO. Publie pool[0..n) (seqlock : jamais bloquant, jamais attendu). */
void rt_meter_publish(rt_meter_t *m, const double *pool);
/* FIL AUDIO, début de bloc : si Python a demandé une relève depuis la dernière, publie pool puis remet à zéro
 * les cases masquées (lecture-et-remise-à-zéro SANS course avec l'accumulation). 1 si relevé. */
int rt_meter_collect(rt_meter_t *m, double *pool);
/* PYTHON. Demande une relève : renvoie un ticket. Faite quand rt_meter_done(m) >= ticket. */
uint64_t rt_meter_request(rt_meter_t *m);
uint64_t rt_meter_done(rt_meter_t *m);
/* PYTHON. Dernière zone publiée, cohérente. Renvoie son numéro de publication (>= 1), 0 si rien de publié
 * ou lecture impossible après les essais (écrivain en continu : très improbable). */
uint64_t rt_meter_read(rt_meter_t *m, double *dst);
#endif
