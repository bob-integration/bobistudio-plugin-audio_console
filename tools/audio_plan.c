// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* audio_plan.c — exécuteur de plan de la console audio : UN appel C par bloc (CONSOLE_AUDIO.md § 5).
 *
 * Python (engine.py) compile la structure en une table plate d'opérations ; dsp_plan_run la parcourt
 * pour un bloc. Aucun état statique : tampons, états, coefficients, gains et compteurs sont des
 * tableaux possédés par Python, adressés par pointeur absolu dans la table. La table est immuable
 * après construction : un réglage à chaud (set) écrit dans les tableaux pointés (coefficients,
 * cibles de gain), sous le verrou du plan, jamais dans la table.
 * Chaque opération appelle EXACTEMENT les mêmes noyaux, avec les mêmes arguments (conversions
 * double -> float comprises), que l'exécuteur Python de référence : résultat identique au bit.
 */
#define _GNU_SOURCE                    /* syscall(), kill(), clock_gettime() sous -std=c11 */
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <math.h>
#include <signal.h>
#include <time.h>
#include <unistd.h>
#include <sched.h>
#include <sys/syscall.h>
#include <linux/futex.h>
#include "audio_dsp.h"
#include "plugin_shm.h"

#define PLAN_ABI 15   /* 2 : pool float64 des accumulateurs de bus, OP_CONV, OP_OVER, FTZ/DAZ ;
                        3 : slots de mesure à 13 doubles (par canal), OP_BP_SAVE/OP_BP_MIX (bypass),
                            OP_MIXF (ordre vers une sortie N-1), canal et drapeau bypass dans OP_COMP/GATE/LIMITER ;
                        4 : OP_MONO (moniteur d'écoute) ;
                        5 : porte et niveau vivants des générateurs (surimpression, 0.4.17) ;
                        6 : slot à 16 doubles, réduction du limiteur séparée de celle du compresseur (0.4.25) ;
                        7 : OP_ABSMAX2, OP_DYN_DET, OP_MULG, OP_MS (lien stéréo, key, mode d'entrée M/S — 0.4.42) ;
                        8 : mixage automatique de micros, OP_AM_DETECT / OP_AUTOMIX + dsp_automix (codes à partir de 40) ;
                        9 : plugins tiers, OP_PLUGIN + dsp_plugin_run (co-processus, tools/plugin_shm.h) ;
                        10 : sonie R128 accumulée par le plan, OP_R128 + dsp_r128_* (état en mémoire partagée, 0.4.53) ;
                        11 : préambule du bloc dans le plan — OP_FADE (fondus comptés en blocs), OP_AFV_STEP / OP_AFV_APPLY
                            (position AFV et gain du fader), OP_INS_GATE (porte de retour d'un insert), OP_DEADLINE
                            (échéance commune des plugins), dsp_plan_exec ; 0.4.54 ;
                        12 : OP_DYN_DET i1 = 2 : ducker (dsp_duck_det, réduction dans les cases du gate du slot du module) ;
                            0.4.70 ;
                        13 : OP_LIMTP, limiteur true peak (dsp_limtp), mêmes champs que OP_LIMITER ; 0.4.103 ;
                        14 : TRANSITION AFV RÉGLABLE (2026-10-18) — OP_AFV_STEP : état double[3] {t, cible armée,
                            attente}, commande double[9] (pas et attente PROPRES au sens ouverture / fermeture) ;
                            OP_AFV_APPLY : loi de courbe (classic t², linear, power, scurve) ;
                        15 : dsp_automix — loi « partage pur », rôle par membre (override / mute), maintien, référence
                            d'ambiance adaptative ; poids et niveaux sur 2n, prm sur AM_PRM (sorties comprises) ; 0.4.141 */
/* Slot de mesure (double[16]) : 0 crête, 1 Σ², 2 n, 3 GR compresseur max, 4 gate max,
 * 5..6 crête par canal, 7..8 Σ² par canal, 9..10 GR compresseur par canal, 11..12 gate par canal,
 * 13 GR limiteur max, 14..15 GR limiteur par canal. */

enum {
    OP_INPUT = 1, OP_GEN_TONE, OP_GEN_PINK, OP_GAIN, OP_PAN, OP_BIQUAD, OP_EQ4, OP_COMP, OP_GATE,
    OP_LIMITER, OP_DELAY, OP_COPY, OP_MIX, OP_NMINUS, OP_METER, OP_CONV, OP_OVER,
    OP_BP_SAVE, OP_BP_MIX, OP_MIXF, OP_MONO,
    OP_ABSMAX2, OP_DYN_DET, OP_MULG, OP_MS, OP_R128,
    OP_FADE, OP_AFV_STEP, OP_AFV_APPLY, OP_INS_GATE, OP_DEADLINE, OP_LIMTP,
    OP_AM_DETECT = 40, OP_AUTOMIX = 41,
    OP_PLUGIN = 60
};

/* Enregistrement d'opération (96 octets, sans remplissage). i[0] = code. Les pointeurs sont des
 * adresses absolues ; « base » d'un tampon = adresse de sa 1re rangée (rangées contiguës de B). */
typedef struct {
    int32_t i[8];
    double d[2];
    uint64_t p[6];
} PlanOp;

int dsp_plan_abi_version(void) { return PLAN_ABI; }
int dsp_plan_op_size(void) { return (int)sizeof(PlanOp); }

#define PF(k) ((float *)(uintptr_t)o->p[k])
#define PD(k) ((double *)(uintptr_t)o->p[k])

/* dst(float64) += g·src avec conversion de largeur (miroir de Plan._mixer) : les sommes de bus
 * sont accumulées en double, arrondies UNE fois vers float32 par OP_CONV. */
static void mixw(const float *s, double *d, int ws, int wb, int B, double g0, double g1) {
    if (ws == wb) {
        for (int c = 0; c < ws; c++) dsp_mix_add64(s + (size_t)c * B, d + (size_t)c * B, B, (float)g0, (float)g1);
    } else if (ws == 1) {
        dsp_pan_mono_add64(s, d, d + B, B, 0.0f, 0.0f, (float)g0, (float)g1);    /* centre : −3 dB */
    } else {
        dsp_mix_add64(s, d, B, (float)(0.5 * g0), (float)(0.5 * g1));
        dsp_mix_add64(s + B, d, B, (float)(0.5 * g0), (float)(0.5 * g1));
    }
}

/* dst(float32) += g·src avec conversion de largeur (miroir de Plan._mixer32) : l'ordre vers une sortie N-1. */
static void mixw32(const float *s, float *d, int ws, int wb, int B, double g0, double g1) {
    if (ws == wb) {
        for (int c = 0; c < ws; c++) dsp_mix_add(s + (size_t)c * B, d + (size_t)c * B, B, (float)g0, (float)g1);
    } else if (ws == 1) {
        dsp_pan_mono_add(s, d, d + B, B, 0.0f, 0.0f, (float)g0, (float)g1);      /* centre : −3 dB */
    } else {
        dsp_mix_add(s, d, B, (float)(0.5 * g0), (float)(0.5 * g1));
        dsp_mix_add(s + B, d, B, (float)(0.5 * g0), (float)(0.5 * g1));
    }
}

static int plan_run(const PlanOp *ops, int nops, int B, const uint64_t *flow_ptr, const int32_t *flow_rows);

/* ---------------------------------------------------------------- mixage automatique de micros
 * Un groupe de n membres (tranches). Appelé UNE fois par bloc, AVANT les tranches ; il lit les énergies que
 * OP_AM_DETECT a mesurées au bloc précédent et écrit la CIBLE du gain automatique de chaque membre (gains[i] =
 * adresse d'un {cur, cible} double) ; l'OP_GAIN du membre y monte en rampe sur le bloc. Exporté : l'exécuteur
 * Python l'appelle aussi (même code, même bit).
 *   energy[i] Σx² du dernier bloc AVANT le fader (tous canaux), count[i] nb d'échantillons correspondants,
 *   energy[n + i] Σx² au point du mixage (après fader / mute) : nul = membre FERMÉ,
 *   weight[i] poids en puissance (10^(dB/10)), weight[n + i] rôle du membre (0 auto, 1 override = plein gain hors
 *   partage, 2 mute = coupé par l'automix, hors partage),
 *   lev[i] niveau estimé (état, carré moyen) ; partage pur : lev[n + i] plancher de bruit adaptatif, lev[2n + i]
 *   part TENUE (poids·niveau du dernier bloc où quelqu'un parlait),
 *   prm = AM_PRM doubles (cf. AM_*) — entrées écrites par Python, sorties AM_O_* écrites ici (lues par /state).
 * Deux lois (prm[AM_MODE]) :
 *  PORTE (0, la loi d'origine, gardée au bit pour les groupes existants) :
 *   1. un membre dont le bloc est NUL au point du mixage (coupé, fader fermé) est FERMÉ : hors partage, niveau oublié ;
 *   2. si au moins un membre ouvert dépasse le SEUIL absolu, chaque niveau suit son carré moyen (attaque si plus
 *      fort, relâche sinon) ; sinon (maintien) les niveaux sont GELÉS : le dernier partage tient pendant les silences ;
 *   3. part_i = poids·niveau / Σ (parts égales si tout est nul), relevée au plancher, puis normalisée :
 *      Σ g² = 1 sur les membres ouverts (gain total constant) ; un fermé reçoit le plancher (il revient doucement) ;
 *   4. aucun membre ouvert : cibles tenues ; groupe arrêté : cibles 1 (niveaux suivis quand même).
 *  PARTAGE PUR (1) — le principe publié du partage de gain (gain total constant, l'atténuation due au nombre de micros
 *  ouverts est implicite) : AUCUN seuil dans la loi de gain.
 *   1. FERMÉS comme ci-dessus ;
 *   2. chaque niveau suit son carré moyen EN CONTINU (attaque / relâche rapides fixées par Python), jamais gelé ;
 *   3. g_i² = T · v_i / Σ v, v_i = w_i·L_i — proportionnel, exactement : Σ g² = T. Un membre dont la part tombe
 *      sous le plancher (−range) y est TENU et sort de la proportion (remplissage : le reste se répartit entre les
 *      autres) ;
 *   4. MAINTIEN du dernier micro : quand aucun membre ne dépasse SON plancher de bruit de AM_MARGIN (décision
 *      relative, pas un seuil absolu : elle n'ouvre ni ne ferme rien), v_i est la part TENUE du dernier bloc où
 *      quelqu'un parlait. Les niveaux, eux, continuent : celui qui s'est tu a déjà décru quand le suivant commence,
 *      le nouveau venu prend sa part dès le bloc qui suit son attaque (geler les niveaux la lui ferait attendre) ;
 *   5. T = 1 sans protection d'ambiance. AVEC elle, une RÉFÉRENCE prend part au partage comme un micro de plus :
 *      R = a · Σ w·N (N = plancher de bruit adaptatif de chaque micro : suit les creux vite, remonte lentement) et
 *      T = Σ w·L / (Σ w·L + R) — un fond stable (bruit, musique) fait baisser TOUS les micros ensemble au lieu d'en
 *      ouvrir un ; la parole, au-dessus du fond, reprend sa part. Le plancher reste un minimum absolu par micro. */
enum { AM_ON, AM_ATT, AM_REL, AM_THR, AM_FLOOR, AM_MODE, AM_HOLD, AM_AMB, AM_AMB_GAIN, AM_NF_DOWN, AM_NF_UP, AM_MARGIN,
       AM_O_HOLDING, AM_O_TOTAL, AM_O_REF, AM_PRM };
int dsp_automix_prm_size(void) { return AM_PRM; }

void dsp_automix(int n, const double *energy, const double *count, const double *weight,
                 double *prm, double *lev, const uint64_t *gains) {
    const double a_att = prm[AM_ATT], a_rel = prm[AM_REL], thr = prm[AM_THR], fl = prm[AM_FLOOR];
    const int share = prm[AM_MODE] != 0.0, hold = prm[AM_HOLD] != 0.0;
    const double *role = weight + n;
    double *nf = lev + n, *held = lev + 2 * n;
#define AM_AUTO(i) (energy[n + (i)] > 0.0 && role[i] == 0.0)
#define AM_TGT(i) (((double *)(uintptr_t)gains[i])[1])
    int talk = 0, nopen = 0;
    if (!share) {
        for (int i = 0; i < n; i++)
            if (AM_AUTO(i) && energy[i] / count[i] > thr) talk = 1;
    } else {
        for (int i = 0; i < n; i++) {                  /* plancher de bruit adaptatif (statistique de minimum) */
            if (!AM_AUTO(i)) continue;
            double ms = energy[i] / count[i], f = nf[i];
            if (!(f > 0.0)) f = 0.01 * ms;             /* départ 20 dB SOUS le premier bloc : ce qui sonne au
                                                          démarrage compte comme parole tant que le plancher ne l'a pas
                                                          rejoint (≈ 3 s à 3 dB/s), jamais comme fond d'emblée */
            else if (ms < f) f += prm[AM_NF_DOWN] * (ms - f);
            else { f *= prm[AM_NF_UP]; if (f > ms) f = ms; }
            if (f < 1e-20) f = 1e-20;
            nf[i] = f;
            if (ms > prm[AM_MARGIN] * f) talk = 1;
        }
    }
    const int holding = hold && !talk;
    double sum = 0.0, nsum = 0.0;
    for (int i = 0; i < n; i++) {
        double ms = energy[i] / count[i];
        if (!AM_AUTO(i)) { lev[i] = 0.0; continue; }
        nopen++;
        if (share || !holding) lev[i] += (ms > lev[i] ? a_att : a_rel) * (ms - lev[i]);
        sum += weight[i] * lev[i];
    }
    prm[AM_O_HOLDING] = (nopen && holding) ? 1.0 : 0.0;
    prm[AM_O_TOTAL] = 1.0;
    prm[AM_O_REF] = 0.0;
    if (prm[AM_ON] == 0.0) {
        for (int i = 0; i < n; i++) AM_TGT(i) = 1.0;
        return;
    }
    for (int i = 0; i < n; i++)
        if (role[i] == 1.0) AM_TGT(i) = 1.0;            /* override : plein gain, hors partage */
        else if (role[i] == 2.0) AM_TGT(i) = 0.0;       /* mute de l'automix */
    if (nopen == 0) return;
    if (!share) {
        double norm = 0.0;
        for (int i = 0; i < n; i++) {
            if (!AM_AUTO(i)) continue;
            double sh = sum > 1e-30 ? weight[i] * lev[i] / sum : 1.0 / nopen;
            norm += sh < fl ? fl : sh;
        }
        for (int i = 0; i < n; i++) {
            if (role[i] != 0.0) continue;
            double sh = fl;
            if (energy[n + i] > 0.0) {
                sh = sum > 1e-30 ? weight[i] * lev[i] / sum : 1.0 / nopen;
                if (sh < fl) sh = fl;
            }
            AM_TGT(i) = sqrt(sh / norm);
        }
        return;
    }
    /* partage pur. Parts v_i : courantes, ou tenues (maintien) ; T ; puis remplissage au-dessus du plancher */
    double vsum = 0.0;
    for (int i = 0; i < n; i++) {
        if (!AM_AUTO(i)) { held[i] = 0.0; continue; }
        if (!holding) held[i] = weight[i] * lev[i];
        vsum += held[i];
        nsum += weight[i] * nf[i];
    }
    if (holding && !(vsum > 1e-30)) {                  /* rien à tenir (personne n'a encore parlé) : parts courantes */
        vsum = 0.0;
        for (int i = 0; i < n; i++)
            if (AM_AUTO(i)) { held[i] = weight[i] * lev[i]; vsum += held[i]; }
    }
    double T = 1.0;
    if (prm[AM_AMB] != 0.0 && sum > 1e-30) {
        double r = prm[AM_AMB_GAIN] * nsum;
        T = sum / (sum + r);
        prm[AM_O_REF] = r;
    }
    prm[AM_O_TOTAL] = T;
    const int uni = !(vsum > 1e-30);                   /* aucune part connue : parts égales */
    for (int i = 0; i < n; i++)                        /* AM_TGT < 0 = « pas encore au plancher » pendant le calcul */
        if (role[i] == 0.0) AM_TGT(i) = AM_AUTO(i) ? -1.0 : sqrt(fl);
    int nfl = 0;
    for (int pass = 0; pass <= n; pass++) {
        double s = 0.0;
        int nfree = 0;
        for (int i = 0; i < n; i++)
            if (AM_AUTO(i) && AM_TGT(i) < 0.0) { s += uni ? 1.0 : held[i]; nfree++; }
        double budget = T - nfl * fl;
        if (nfree == 0) break;
        if (budget <= 0.0 || !(s > 1e-300)) {          /* plancher intenable (beaucoup de micros) : parts égales */
            for (int i = 0; i < n; i++)
                if (AM_AUTO(i)) AM_TGT(i) = sqrt(T / nopen);
            break;
        }
        int floored = 0;
        for (int i = 0; i < n; i++) {
            if (!(AM_AUTO(i) && AM_TGT(i) < 0.0)) continue;
            if (budget * (uni ? 1.0 : held[i]) / s < fl) { AM_TGT(i) = sqrt(fl); nfl++; floored = 1; }
        }
        if (floored) continue;
        for (int i = 0; i < n; i++)
            if (AM_AUTO(i) && AM_TGT(i) < 0.0) AM_TGT(i) = sqrt(budget * (uni ? 1.0 : held[i]) / s);
        break;
    }
#undef AM_AUTO
#undef AM_TGT
}

/* Retourne 0, ou -(1 + index) de l'opération au code inconnu. flow_ptr[f] : adresse du bloc
 * (rangées, B) float32 contigu du flux f, 0 = absent/invalide ; flow_rows[f] : nombre de rangées.
 * pool : tampons float32 ; pool64 : accumulateurs de bus float64. Tous deux remis à zéro ici.
 * FTZ|DAZ est posé sur le fil appelant pour la durée de l'appel puis RESTAURÉ (rien ne fuit). */
/* ---------------------------------------------------------------- plugin tiers (co-processus)
 * UN bloc d'un insert plugin. seg = segment partagé (tools/plugin_shm.h), pst = état PRIVÉ int64[PST_N]
 * (possédé par Python, jamais dans le segment), ch0 / ch1 = les canaux de l'insert, traités EN PLACE seulement
 * si le bloc revient à temps et fini ; sinon ils restent tels quels : le bloc passe SEC. deadline_ns = échéance
 * ABSOLUE (CLOCK_MONOTONIC) : la plus proche de « maintenant + budget de l'insert » et de l'échéance commune du
 * bloc (`*plan_deadline`, posée par Python avant le bloc ; 0 = aucune). Exporté : l'exécuteur Python l'appelle
 * aussi. Règle de confiance : rien de ce qui est lu dans le segment ne décide d'une taille, d'un pointeur ou d'un
 * pid ; `done` / `out_seq` sont comparés par ÉGALITÉ avec pst[PST_SEQ] ; la sortie est copiée puis contrôlée sur
 * la copie. Jamais deux blocs en vol ; après pst[PST_WD_BLOCKS] blocs occupés, SIGKILL (kill() ne bloque pas) —
 * le superviseur Python récolte le processus et relance une génération. Retour : PLUG_OK | PLUG_DRY_*. */
static inline uint32_t seg_ld(const uint8_t *seg, int off) {
    return __atomic_load_n((const uint32_t *)(seg + off), __ATOMIC_ACQUIRE);
}

static inline int64_t mono_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000000000LL + t.tv_nsec;
}

static int plug_dry(int64_t *pst, int code, int idx) {
    pst[idx]++;
    pst[PST_LAST] = code;
    return code;
}

int dsp_plugin_run(uint8_t *seg, int64_t *pst, float *ch0, float *ch1, int nch, int B, const int64_t *plan_deadline) {
    if (nch < 1 || nch > PLUG_MAXCH || B < 1 || B > PLUG_MAXB)
        return plug_dry(pst, PLUG_DRY_NOHOST, PST_DRY_NOHOST);
    if (pst[PST_PID] <= 0 || seg_ld(seg, PO_HOST_READY) != (uint32_t)pst[PST_GEN])
        return plug_dry(pst, PLUG_DRY_NOHOST, PST_DRY_NOHOST);
    uint32_t seq = (uint32_t)pst[PST_SEQ];
    if (pst[PST_PENDING]) {
        if (seg_ld(seg, PO_DONE) != seq) {
            if (++pst[PST_BUSY_RUN] >= pst[PST_WD_BLOCKS]) {
                kill((pid_t)pst[PST_PID], SIGKILL);
                pst[PST_KILLS]++;
                pst[PST_PID] = 0;                       /* plus de bloc soumis : le superviseur relance */
            }
            return plug_dry(pst, PLUG_DRY_BUSY, PST_DRY_BUSY);
        }
        pst[PST_PENDING] = 0;
    }
    pst[PST_BUSY_RUN] = 0;
    float *ch[2] = {ch0, nch > 1 ? ch1 : ch0};
    for (int c = 0; c < nch; c++)
        memcpy(seg + PO_IN + (size_t)c * PLUG_MAXB * 4, ch[c], (size_t)B * sizeof(float));
    seq++;
    pst[PST_SEQ] = seq;
    pst[PST_SUBMITTED]++;
    int64_t t0 = mono_ns();
    int64_t dl = t0 + pst[PST_BUDGET_NS];
    if (plan_deadline && *plan_deadline > 0 && *plan_deadline < dl) dl = *plan_deadline;
    __atomic_store_n((uint32_t *)(seg + PO_REQ), seq, __ATOMIC_RELEASE);
    syscall(SYS_futex, (uint32_t *)(seg + PO_REQ), FUTEX_WAKE, 1, NULL, NULL, 0);
    for (;;) {
        uint32_t d = seg_ld(seg, PO_DONE);
        if (d == seq) break;
        if (mono_ns() >= dl) break;
        struct timespec ts = {dl / 1000000000LL, dl % 1000000000LL};
        syscall(SYS_futex, (uint32_t *)(seg + PO_DONE), FUTEX_WAIT_BITSET, d, &ts, NULL, FUTEX_BITSET_MATCH_ANY);
    }
    int64_t rt = mono_ns() - t0;
    pst[PST_RT_LAST] = rt;
    if (rt > pst[PST_RT_MAX]) pst[PST_RT_MAX] = rt;
    if (seg_ld(seg, PO_DONE) != seq || seg_ld(seg, PO_OUT_SEQ) != seq) {
        pst[PST_PENDING] = 1;
        return plug_dry(pst, PLUG_DRY_LATE, PST_DRY_LATE);
    }
    float tmp[PLUG_MAXCH][PLUG_MAXB];
    for (int c = 0; c < nch; c++) {
        memcpy(tmp[c], seg + PO_OUT + (size_t)c * PLUG_MAXB * 4, (size_t)B * sizeof(float));
        for (int i = 0; i < B; i++)
            if (!isfinite(tmp[c][i])) return plug_dry(pst, PLUG_DRY_NAN, PST_DRY_NAN);
    }
    for (int c = 0; c < nch; c++) memcpy(ch[c], tmp[c], (size_t)B * sizeof(float));
    pst[PST_OK]++;
    pst[PST_LAST] = PLUG_OK;
    return PLUG_OK;
}

/* ---------------------------------------------------------------- sonie R128 (EBU Tech 3341 / BS.1770-4)
 * Accumulation PAR BLOC, dans le plan (ABI 10) : l'exécuteur C n'a plus besoin de Python entre deux blocs.
 * L'état est UN tableau int64 possédé par Python (dsp.R128 l'alloue une fois, hors du fil audio) et adressé par
 * l'enregistrement OP_R128 ; ce code n'alloue jamais. Disposition (mots de 8 octets) : entête R128Hdr, puis
 * hist[cap] (double : puissance moyenne par TRANCHE DE 100 ms, anneau de 30 = 3 s), icount[nbins] (int64) et
 * ipower[nbins] (double) :
 * l'HISTOGRAMME de l'intégré (nombre + somme des puissances par case de `step` LU), de coût constant quelle
 * que soit la durée de mesure.
 * Aucune constante de format : fréquence d'échantillonnage, taille de bloc, case, gate absolu, décalage
 * (−0,691) et gate relatif arrivent de Python à l'initialisation (dsp.py). Seules les durées de la NORME sont ici :
 * momentané 400 ms, court terme 3 s.
 * AUCUN VERROU (0.4.55, dette du plan §6 : le drapeau tournant de la 0.4.53 faisait attendre le fil audio si un fil
 * de contrôle était préempté en le tenant). UN SEUL écrivain de l'état : le fil qui exécute les blocs.
 *   - COMMANDES (départ / arrêt / remise à zéro) : boîte aux lettres à un emplacement. Python (un seul déposant à la
 *     fois, verrou Python) attend que la commande précédente soit accusée (cmd_ack == cmd_seq), écrit cmd_code, puis
 *     publie cmd_seq + 1 (release). Le fil audio la lit en tête de dsp_r128_add (acquire), l'applique, accuse.
 *     Sans fil audio (tests pas à pas, console arrêtée), dsp_r128_cmd applique directement : l'appelant garantit
 *     alors qu'aucun bloc ne tourne (dsp.R128 : `Dsp.r128_async` faux).
 *   - LECTURES : verrou de SÉQUENCE (seq impair pendant une écriture). Le lecteur calcule sur l'état vivant puis
 *     vérifie que seq n'a pas bougé, sinon recommence ; il n'arrête jamais l'écrivain. Les indices lus (head, len)
 *     sont des mots alignés, ramenés dans leurs bornes : un calcul sur un état en cours d'écriture est faux mais
 *     sans danger, et il est jeté.
 * Choix de l'exécuteur Python (référence) : il appelle CES MÊMES fonctions (comme dsp_plugin_run, dsp_automix) ;
 * une seconde implémentation Python ne prouverait qu'un accord entre deux codes qu'il faudrait tenir à
 * l'identique à jamais. La référence ABSOLUE est la norme (tests/verif_console_plan_c.py, sinus 1 kHz). */
typedef struct {
    int64_t block, nb100, n400, cap, nbins, len, head, count, state, isteps;
    int64_t seq;            /* verrou de séquence : impair pendant une écriture (écrivain unique) */
    int64_t cmd_seq;        /* boîte aux lettres : numéro de la dernière commande déposée (Python) */
    int64_t cmd_ack;        /* numéro de la dernière commande appliquée (écrivain) */
    int64_t cmd_code;       /* commande déposée : 1 départ, 2 arrêt, 3 remise à zéro */
    double abs_gate, step, offset, rel_gate;
    double acc;             /* 100 ms slice being filled: sum of the per-block mean powers */
    int64_t acc_n;          /* blocks in it (a slice is pushed to hist when acc_n reaches nb100) */
} R128Hdr;

/* History per 100 ms SLICE, not per block (0.4.177). Per block, the 3 s window held 3·fs/B entries — 9 000 at
 * B = 16 — and the audio thread re-summed all of them (plus the 400 ms ones) at every meter publication. Measured
 * on dell-1 (2026-11-09, memory saturated, cold cache): 91 µs on average, 266 µs at worst, for a 333 µs block —
 * the periodic overruns of a console at 16/16. Per slice: 30 and 4 entries whatever B. The norm steps by 100 ms
 * anyway (EBU Tech 3341: momentary/short-term updated at least 10 times a second, integrated gated on 400 ms
 * windows every 100 ms): momentary/short-term now cover the last COMPLETE slices (up to 100 ms older). */
#define R128_SLICES_3S 30
#define R128_SLICES_400MS 4

#define R128_HIST(h) ((double *)((R128Hdr *)(h) + 1))
#define R128_ICOUNT(h) ((int64_t *)(R128_HIST(h) + (h)->cap))
#define R128_IPOWER(h) ((double *)(R128_ICOUNT(h) + (h)->nbins))

static inline void r128_wbegin(R128Hdr *h) {
    __atomic_store_n(&h->seq, h->seq + 1, __ATOMIC_RELAXED);
    __atomic_thread_fence(__ATOMIC_RELEASE);
}
static inline void r128_wend(R128Hdr *h) { __atomic_store_n(&h->seq, h->seq + 1, __ATOMIC_RELEASE); }

int64_t dsp_r128_words(int block, int fs, int nbins) {
    (void)block; (void)fs;
    return (int64_t)(sizeof(R128Hdr) / 8) + R128_SLICES_3S + 2LL * nbins;
}

/* Retourne 0, ou -1 si block ne divise pas le pas de 100 ms du gating (fs/10). */
int dsp_r128_init(void *mem, int block, int fs, int nbins, double abs_gate, double step, double offset, double rel_gate) {
    if (block < 1 || (fs / 10) % block) return -1;
    R128Hdr *h = (R128Hdr *)mem;
    memset(h, 0, sizeof *h);
    h->block = block;
    h->nb100 = fs / 10 / block;
    h->n400 = R128_SLICES_400MS;
    h->cap = R128_SLICES_3S;
    h->nbins = nbins;
    h->abs_gate = abs_gate;
    h->step = step;
    h->offset = offset;
    h->rel_gate = rel_gate;
    memset(R128_HIST(h), 0, (size_t)(h->cap) * 8 + (size_t)nbins * 16);
    return 0;
}

static double r128_lufs(const R128Hdr *h, double p) { return p > 0.0 ? h->offset + 10.0 * log10(p) : -INFINITY; }

/* Moyenne des k dernières tranches de 100 ms, de la plus ancienne à la plus récente. */
static double r128_mean_last(const R128Hdr *h, int64_t head, int64_t k) {
    const double *hist = R128_HIST(h);
    double t = 0.0;
    int64_t i = head - k;
    if (i < 0) i += h->cap;
    for (int64_t j = 0; j < k; j++) {
        t += hist[i];
        if (++i == h->cap) i = 0;
    }
    return t / (double)k;
}

/* Applique une commande (écrivain seulement, entre r128_wbegin et r128_wend). */
static void r128_apply(R128Hdr *h, int cmd) {
    if (cmd == 1 || cmd == 3) {
        memset(R128_ICOUNT(h), 0, (size_t)h->nbins * 8);
        memset(R128_IPOWER(h), 0, (size_t)h->nbins * 8);
        h->isteps = 0;
        h->state = cmd == 1 ? 1 : 0;
    } else if (cmd == 2 && h->state == 1) {
        h->state = 2;
    }
}

/* Boîte aux lettres : commande déposée et non accusée ? (écrivain seulement, entre wbegin et wend) */
static void r128_poll_mailbox(R128Hdr *h) {
    int64_t s = __atomic_load_n(&h->cmd_seq, __ATOMIC_ACQUIRE);
    if (s == h->cmd_ack) return;
    r128_apply(h, (int)__atomic_load_n(&h->cmd_code, __ATOMIC_RELAXED));
    __atomic_store_n(&h->cmd_ack, s, __ATOMIC_RELEASE);
}

/* Un bloc : en[0..nch) = Σx² K-pondérée par canal (écrite par OP_METER). La commande déposée est appliquée AVANT
 * l'accumulation du bloc (« lue en début de bloc ») : même place que l'ancienne commande sous verrou, prise entre
 * deux blocs. */
void dsp_r128_add(void *mem, const double *en, int nch) {
    R128Hdr *h = (R128Hdr *)mem;
    double e = 0.0;
    for (int c = 0; c < nch; c++) e += en[c];
    r128_wbegin(h);
    r128_poll_mailbox(h);
    h->count++;
    h->acc += e / (double)h->block;
    if (++h->acc_n < h->nb100) {           /* slice not complete: nothing else to do this block */
        r128_wend(h);
        return;
    }
    R128_HIST(h)[h->head] = h->acc / (double)h->nb100;
    h->acc = 0.0;
    h->acc_n = 0;
    if (++h->head == h->cap) h->head = 0;
    if (h->len < h->cap) h->len++;
    if (h->state == 1 && h->len >= h->n400) {
        double p = r128_mean_last(h, h->head, h->n400);
        double lu = r128_lufs(h, p);
        h->isteps++;
        if (lu > h->abs_gate) {
            int64_t k = (int64_t)((lu - h->abs_gate) / h->step);
            if (k > h->nbins - 1) k = h->nbins - 1;
            R128_ICOUNT(h)[k]++;
            R128_IPOWER(h)[k] += p;
        }
    }
    r128_wend(h);
}

/* Dépose une commande dans la boîte aux lettres (Python, un seul déposant). Rend son numéro (> 0), ou 0 si la
 * précédente n'est pas encore accusée (réessayer : jamais bloquant). Le fil audio l'applique au bloc suivant. */
int64_t dsp_r128_post(void *mem, int cmd) {
    R128Hdr *h = (R128Hdr *)mem;
    int64_t s = __atomic_load_n(&h->cmd_seq, __ATOMIC_RELAXED);
    if (__atomic_load_n(&h->cmd_ack, __ATOMIC_ACQUIRE) != s) return 0;
    __atomic_store_n(&h->cmd_code, (int64_t)cmd, __ATOMIC_RELAXED);
    __atomic_store_n(&h->cmd_seq, s + 1, __ATOMIC_RELEASE);
    return s + 1;
}

int64_t dsp_r128_acked(void *mem) { return __atomic_load_n(&((R128Hdr *)mem)->cmd_ack, __ATOMIC_ACQUIRE); }

/* cmd : 1 départ (remise à zéro puis accumulation), 2 arrêt (valeur figée), 3 remise à zéro (au repos).
 * Application DIRECTE : réservée au cas où aucun bloc ne tourne (l'appelant devient l'écrivain). Une commande
 * restée dans la boîte aux lettres est appliquée d'abord (l'ordre des commandes est conservé). */
void dsp_r128_cmd(void *mem, int cmd) {
    R128Hdr *h = (R128Hdr *)mem;
    r128_wbegin(h);
    r128_poll_mailbox(h);
    r128_apply(h, cmd);
    r128_wend(h);
}

/* out[6] = momentané, court terme, intégré (−inf sans mesure), état (0 repos, 1 en cours, 2 figé), pas de 100 ms
 * écoulés en mesure, blocs comptés. Le double gating de l'intégré (absolu puis relatif) est ici, une seule fois. */
static void r128_compute(const R128Hdr *h, double *out, int integrated) {
    int64_t len = __atomic_load_n(&h->len, __ATOMIC_RELAXED), head = __atomic_load_n(&h->head, __ATOMIC_RELAXED);
    if (len > h->cap) len = h->cap;
    if (head < 0 || head >= h->cap) head = 0;
    out[0] = len ? r128_lufs(h, r128_mean_last(h, head, len < h->n400 ? len : h->n400)) : -INFINITY;
    out[1] = len ? r128_lufs(h, r128_mean_last(h, head, len)) : -INFINITY;
    out[3] = (double)h->state;
    out[4] = (double)h->isteps;
    out[5] = (double)h->count;
    out[2] = -INFINITY;
    if (!integrated || !h->isteps) return;  /* nothing gated in yet: the 2·nbins walk would only find zeros */
    const int64_t *cn = R128_ICOUNT(h);
    const double *pw = R128_IPOWER(h);
    int64_t n = 0;
    double sp = 0.0;
    for (int64_t k = 0; k < h->nbins; k++) { n += cn[k]; sp += pw[k]; }
    double v = -INFINITY;
    if (n) {
        double rel = r128_lufs(h, sp / (double)n) + h->rel_gate;
        int64_t k0 = (int64_t)floor((rel - h->abs_gate) / h->step + 0.5);   /* 1re case dont le centre passe le gate relatif */
        if (k0 < 0) k0 = 0;
        int64_t n2 = 0;
        double sp2 = 0.0;
        for (int64_t k = k0; k < h->nbins; k++) { n2 += cn[k]; sp2 += pw[k]; }
        if (n2) v = r128_lufs(h, sp2 / (double)n2);
    }
    out[2] = v;
}

/* Lecture depuis N'IMPORTE QUEL fil, sans verrou (seqlock, nouvelle tentative). Rend le nombre de tentatives
 * (>= 1) ; au-delà de 256 (écrivain en continu : jamais vu), la dernière lecture est rendue telle quelle. */
int dsp_r128_read(void *mem, double *out) {
    const R128Hdr *h = (const R128Hdr *)mem;
    int tries = 0;
    for (;;) {
        tries++;
        int64_t s1 = __atomic_load_n(&h->seq, __ATOMIC_ACQUIRE);
        if ((s1 & 1) && tries < 256) { sched_yield(); continue; }
        r128_compute(h, out, 1);
        __atomic_thread_fence(__ATOMIC_ACQUIRE);
        if (__atomic_load_n(&h->seq, __ATOMIC_RELAXED) == s1 || tries >= 256) return tries;
    }
}

/* Lecture par l'ÉCRIVAIN lui-même (le fil audio, pour l'instantané des vu-mètres) : aucune course possible.
 * SANS l'intégré (out[2] = −inf) : parcourir l'histogramme (2·nbins = 8 000 cases, 256 Ko) n'a rien à faire dans le
 * fil temps réel. Le fil qui met les vu-mètres en forme lit l'intégré lui-même (dsp_r128_read, verrou de séquence). */
void dsp_r128_read_owner(void *mem, double *out) { r128_compute((const R128Hdr *)mem, out, 0); }

/* PROTOCOLE DES COMMANDES À CHAUD (ABI 11). Python écrit une commande dans un petit tableau double[] dont le mot 0
 * est une SÉQUENCE (verrou de séquence, UN seul écrivain, sous le verrou du plan) : séquence +1 (impaire), champs,
 * séquence +1 (paire). Aucune allocation, aucun verrou que ce fil attendrait. Ici : lecture cohérente de
 * slot[1..n-1] dans out[1..n-1]. Retourne 0 si une écriture est en cours ou a eu lieu pendant la lecture : l'appelant
 * saute CE bloc et reprend au suivant (au pire un bloc de retard, jamais une valeur mélangée, jamais d'attente).
 * Mots aligned de 64 bits : atomiques sur x86-64 (ordre des écritures conservé, TSO) ; les accès C sont atomiques. */
static int cmd_read(const double *slot, int n, double *out) {
    double s1, s2;
    __atomic_load(&slot[0], &s1, __ATOMIC_ACQUIRE);
    if (fmod(s1, 2.0) != 0.0) return 0;
    for (int k = 1; k < n; k++) __atomic_load(&slot[k], &out[k], __ATOMIC_RELAXED);
    __atomic_thread_fence(__ATOMIC_ACQUIRE);
    __atomic_load(&slot[0], &s2, __ATOMIC_RELAXED);
    return s1 == s2;
}

int dsp_plan_run(const void *ops_, int nops, float *pool, int64_t pool_floats,
                 double *pool64, int64_t pool64_doubles, int B,
                 const uint64_t *flow_ptr, const int32_t *flow_rows, int nflows) {
    (void)nflows;
    memset(pool, 0, (size_t)pool_floats * sizeof(float));
    memset(pool64, 0, (size_t)pool64_doubles * sizeof(double));
    uint32_t csr = dsp_ftz_enter();
    int rc = plan_run((const PlanOp *)ops_, nops, B, flow_ptr, flow_rows);
    dsp_ftz_leave(csr);
    return rc;
}

/* Exécute une table SANS remettre les pools à zéro : le préambule seul, pour l'exécuteur Python de référence
 * (même code C que dans le plan, donc mêmes bits). */
int dsp_plan_exec(const void *ops_, int nops, int B, const uint64_t *flow_ptr, const int32_t *flow_rows) {
    return plan_run((const PlanOp *)ops_, nops, B, flow_ptr, flow_rows);
}

static int plan_run(const PlanOp *ops, int nops, int B, const uint64_t *flow_ptr, const int32_t *flow_rows) {
    for (int k = 0; k < nops; k++) {
        const PlanOp *o = &ops[k];
        switch (o->i[0]) {
        case OP_INPUT: {                       /* i1 flux, i2 need, i3 nb canaux ; p0 dst, p1 compteur, p2 canaux */
            float *dst = PF(0);
            const int32_t *chs = (const int32_t *)(uintptr_t)o->p[2];
            int f = o->i[1];
            if (f >= 0 && flow_ptr[f] && flow_rows[f] >= o->i[2]) {
                const float *src = (const float *)(uintptr_t)flow_ptr[f];
                for (int i = 0; i < o->i[3]; i++) memcpy(dst + (size_t)i * B, src + (size_t)chs[i] * B, (size_t)B * sizeof(float));
            } else {
                memset(dst, 0, (size_t)o->i[3] * B * sizeof(float));
                (*(int64_t *)(uintptr_t)o->p[1])++;
            }
            break;
        }
        /* Générateurs. Surimpression (ABI 5) : p2 poids {cur,cible} (1 = coupé : rien n'est calculé),
         * p3 niveau vivant (double, remplace d0), p4 signal choisi (double : 0 sinus, 1 rose ; i2 = le mien).
         * p2 = p3 = p4 = 0 : générateur-source d'avant, inconditionnel. */
        case OP_GEN_TONE: {                    /* i1 nb canaux ; d0 amp, d1 Hz ; p0 dst, p1 phase */
            if (o->p[2] && PD(2)[0] == 1.0 && PD(2)[1] == 1.0) break;
            if (o->p[4] && (int)*PD(4) != o->i[2]) break;
            float *dst = PF(0);
            dsp_sine(dst, B, (float)(o->p[3] ? *PD(3) : o->d[0]), (float)o->d[1], PD(1));
            for (int c = 1; c < o->i[1]; c++) memcpy(dst + (size_t)c * B, dst, (size_t)B * sizeof(float));
            break;
        }
        case OP_GEN_PINK: {                    /* i1 nb canaux ; d0 rms ; p0 dst, p1 état */
            if (o->p[2] && PD(2)[0] == 1.0 && PD(2)[1] == 1.0) break;
            if (o->p[4] && (int)*PD(4) != o->i[2]) break;
            float *dst = PF(0);
            dsp_pink(dst, B, (float)(o->p[3] ? *PD(3) : o->d[0]), PD(1));
            for (int c = 1; c < o->i[1]; c++) memcpy(dst + (size_t)c * B, dst, (size_t)B * sizeof(float));
            break;
        }
        case OP_GAIN: {                        /* i1 nb canaux ; p0 tampon, p1 gain {cur,cible} */
            double *g = PD(1);
            double g0 = g[0], g1 = g[1];
            if (g0 != 1.0 || g1 != 1.0)
                for (int c = 0; c < o->i[1]; c++) {
                    float *x = PF(0) + (size_t)c * B;
                    dsp_gain_ramp(x, x, B, (float)g0, (float)g1);
                }
            g[0] = g1;
            break;
        }
        case OP_PAN: {                         /* i1 mono ; p0 src, p1 dst, p2 pos {cur,cible} */
            double *g = PD(2);
            const float *s = PF(0);
            float *d = PF(1);
            if (o->i[1]) dsp_pan_mono_add(s, d, d + B, B, (float)g[0], (float)g[1], 1.0f, 1.0f);
            else dsp_balance_add(s, s + B, d, d + B, B, (float)g[0], (float)g[1], 1.0f, 1.0f);
            g[0] = g[1];
            break;
        }
        case OP_BIQUAD: {                      /* p0 tampon (en place), p1 coef, p2 état */
            float *x = PF(0);
            dsp_biquad(x, x, B, PD(1), PD(2));
            break;
        }
        case OP_EQ4: {                         /* p0 tampon, p1 coef(4x5), p2 état(8), p3 actif(int32) */
            float *x = PF(0);
            if (*(const int32_t *)(uintptr_t)o->p[3]) dsp_biquad_chain(x, x, B, PD(1), PD(2), 4);
            break;
        }
        case OP_COMP: case OP_GATE: {          /* i1 canal ; p0 tampon, p1 params, p2 état, p3 slot de mesure (0 = aucun),
                                                  p4 poids « traité » du bypass {cur,cible} (0 = module non bypassable) */
            float *x = PF(0);
            double *st = PD(2), *slot = PD(3), *wet = PD(4);
            int c = o->i[1];
            int live = !(wet && wet[1] == 0.0);        /* bypassé : on traite (état chaud) mais la réduction lue est 0 */
            if (o->i[0] == OP_COMP) {
                dsp_comp(x, x, B, PD(1), st);
                if (slot && live) {
                    if (st[2] > slot[3]) slot[3] = st[2];
                    if (st[2] > slot[9 + c]) slot[9 + c] = st[2];
                }
            } else {
                dsp_gate(x, x, B, PD(1), st);
                if (slot && live) {
                    if (-st[3] > slot[4]) slot[4] = -st[3];
                    if (-st[3] > slot[11 + c]) slot[11 + c] = -st[3];
                }
            }
            break;
        }
        case OP_LIMITER: case OP_LIMTP: {      /* i1 L, i2 canal ; p0 tampon, p1 params, p2 état, p3 slot, p4 poids bypass */
            float *x = PF(0);
            double *st = PD(2), *slot = PD(3), *wet = PD(4);
            if (o->i[0] == OP_LIMTP) dsp_limtp(x, x, B, o->i[1], PD(1), st);   /* état : même [3] gain min */
            else dsp_limiter(x, x, B, o->i[1], PD(1), st);
            if (slot && !(wet && wet[1] == 0.0)) {
                double v = -20.0 * log10(st[3] > 1e-9 ? st[3] : 1e-9);
                if (v > slot[13]) slot[13] = v;
                if (v > slot[14 + o->i[2]]) slot[14 + o->i[2]] = v;
            }
            break;
        }
        case OP_BP_SAVE: {                     /* i1 nb floats ; p0 tampon, p1 sec, p2 poids {cur,cible} : copie seulement en transition/bypass */
            const double *g = PD(2);
            if (g[0] != 1.0 || g[1] != 1.0) memcpy(PF(1), PF(0), (size_t)o->i[1] * sizeof(float));
            break;
        }
        case OP_BP_MIX: {                      /* i1 nb canaux ; p0 tampon (traité), p1 sec, p2 poids {cur,cible} */
            double *g = PD(2);
            if (g[0] != 1.0 || g[1] != 1.0)
                for (int c = 0; c < o->i[1]; c++)
                    dsp_xfade(PF(0) + (size_t)c * B, PF(1) + (size_t)c * B, B, (float)g[0], (float)g[1]);
            g[0] = g[1];
            break;
        }
        case OP_MIXF: {                        /* i1 ws, i2 wb ; p0 src (f32), p1 dst (f32), p3 gain {cur,cible} */
            double *g = PD(3);
            double g0 = g[0], g1 = g[1];
            if (g0 != 0.0 || g1 != 0.0) mixw32(PF(0), PF(1), o->i[1], o->i[2], B, g0, g1);
            g[0] = g1;
            break;
        }
        case OP_ABSMAX2:                       /* p0 a, p1 b, p2 sortie (1 rangée) */
            dsp_absmax2(PF(0), PF(1), PF(2), B);
            break;
        case OP_DYN_DET: {                     /* i1 0 = comp | 1 = gate | 2 = ducker, i2 nb canaux à créditer, i3 1er canal ; p0 commande, p1 params,
                                                  p2 état, p3 slot (0 = aucun), p4 poids bypass (0 = aucun), p5 gain (1 rangée) */
            double *st = PD(2), *slot = PD(3), *wet = PD(4);
            int live = !(wet && wet[1] == 0.0);
            if (o->i[1] == 0) {
                dsp_comp_det(PF(0), PF(5), B, PD(1), st);
                if (slot && live) {
                    if (st[2] > slot[3]) slot[3] = st[2];
                    for (int c = o->i[3]; c < o->i[3] + o->i[2]; c++) if (st[2] > slot[9 + c]) slot[9 + c] = st[2];
                }
            } else {
                if (o->i[1] == 2) dsp_duck_det(PF(0), PF(5), B, PD(1), st);
                else dsp_gate_det(PF(0), PF(5), B, PD(1), st);
                if (slot && live) {
                    if (-st[3] > slot[4]) slot[4] = -st[3];
                    for (int c = o->i[3]; c < o->i[3] + o->i[2]; c++) if (-st[3] > slot[11 + c]) slot[11 + c] = -st[3];
                }
            }
            break;
        }
        case OP_MULG:                          /* i1 nb canaux ; p0 tampon, p1 gain (1 rangée) */
            for (int c = 0; c < o->i[1]; c++) dsp_mulg(PF(0) + (size_t)c * B, PF(1), B);
            break;
        case OP_MS:                            /* d0 k ; p0 tampon stéréo (2 rangées) */
            dsp_ms_decode(PF(0), PF(0) + B, B, (float)o->d[0]);
            break;
        case OP_MONO: {                        /* d0 k ; p0 tampon stéréo (2 rangées), p1 poids mono {cur,cible} */
            double *g = PD(1);
            dsp_mono_xfade(PF(0), PF(0) + B, B, (float)g[0], (float)g[1], (float)o->d[0]);
            g[0] = g[1];
            break;
        }
        case OP_DELAY:                         /* i1 taille, i2 retard ; p0 in, p1 out, p2 anneau, p3 pos */
            dsp_delay(PF(0), PF(1), B, PF(2), o->i[1], o->i[2], (int32_t *)(uintptr_t)o->p[3]);
            break;
        case OP_COPY:                          /* i1 nb floats ; p0 src, p1 dst */
            memcpy(PF(1), PF(0), (size_t)o->i[1] * sizeof(float));
            break;
        case OP_MIX: {                         /* i1 ws, i2 wb, i3 cb? ; p0 src (f32), p1 dst (f64), p2 cb (f64), p3 gain (0 = 1 fixe) */
            double *g = PD(3);
            double g0 = 1.0, g1 = 1.0;
            if (g) { g0 = g[0]; g1 = g[1]; }
            if (!g || g0 != 0.0 || g1 != 0.0) {
                if (o->i[3]) {
                    mixw(PF(0), PD(2), o->i[1], o->i[2], B, g0, g1);
                    for (int c = 0; c < o->i[2]; c++)
                        dsp_acc_add(PD(2) + (size_t)c * B, PD(1) + (size_t)c * B, B);
                } else mixw(PF(0), PD(1), o->i[1], o->i[2], B, g0, g1);
            }
            if (g) g[0] = g1;
            break;
        }
        case OP_NMINUS:                        /* i1 nb canaux ; p0 somme (f64), p1 contribution (f64), p2 sortie (f32) */
            for (int c = 0; c < o->i[1]; c++)
                dsp_sub_gain64(PD(0) + (size_t)c * B, PD(1) + (size_t)c * B, PF(2) + (size_t)c * B, B, 1.0f, 1.0f);
            break;
        case OP_METER: {                       /* i1 nb canaux ; p0 tampon, p1 slot{crête,Σ²,n,..}, p2 corr(0), p3 états K(0), p4 énergies K */
            double *slot = PD(1);
            double m = slot[0], t = 0.0;
            for (int c = 0; c < o->i[1]; c++) {
                const float *x = PF(0) + (size_t)c * B;
                double v = (double)dsp_peak(x, B);
                double ss = dsp_sumsq(x, B);
                if (v > m) m = v;
                t += ss;
                if (c < 2) {                   /* mesure par canal (largeur <= 2) */
                    if (v > slot[5 + c]) slot[5 + c] = v;
                    slot[7 + c] += ss;
                }
            }
            slot[0] = m;
            slot[1] += t;
            slot[2] += (double)B * o->i[1];
            if (o->p[2]) dsp_corr_accum(PF(0), PF(0) + B, B, PD(2));
            if (o->p[3]) {
                const uint64_t *kp = (const uint64_t *)(uintptr_t)o->p[3];
                double *en = PD(4);
                for (int c = 0; c < o->i[1]; c++)
                    en[c] = dsp_kweight_energy(PF(0) + (size_t)c * B, B, (double *)(uintptr_t)kp[c]);
            }
            break;
        }
        case OP_CONV:                          /* i1 nb floats ; p0 src (f64), p1 dst (f32) : l'unique arrondi du bus */
            dsp_f64_to_f32(PD(0), PF(1), o->i[1]);
            break;
        case OP_OVER:                          /* p0 rangée de sortie, p1 slot{compte,verrou,crête,max/appel} */
            dsp_over(PF(0), B, PD(1));
            break;
        case OP_R128:                          /* i1 nb canaux ; p0 état R128 (int64[]), p1 énergies K du bloc (écrites par OP_METER) */
            dsp_r128_add((void *)(uintptr_t)o->p[0], PD(1), o->i[1]);
            break;
        /* ---- préambule du bloc (ABI 11) : ce que Python faisait avant dsp_plan_run, rangé en tête de table.
         * Les mots de commande sont écrits par Python (UN seul écrivain, sous le verrou du plan), les mots d'accusé
         * ("fait", "appliqué", "bougé") par ce code SEUL : jamais deux écrivains sur le même mot. */
        case OP_FADE: {                        /* p0 gain {cur,cible}, p1 commande double[5] {seq, gen, final, pas, fait} */
            double *slot = PD(1), c[4];
            if (!cmd_read(slot, 4, c) || c[1] == slot[4]) break;       /* en cours d'écriture (repris au bloc suivant) / inactif */
            double *g = PD(0), t = g[1], fin = c[2];
            t = fin > t ? (t + c[3] < fin ? t + c[3] : fin) : (t - c[3] > fin ? t - c[3] : fin);
            g[1] = t;
            if (t == fin) slot[4] = c[1];                              /* accusé : cette génération de commande est finie */
            break;
        }
        case OP_AFV_STEP: {                    /* p0 état double[3] {t, cible armée, attente (blocs)}, p1 commande double[9]
                                                  {seq, cible, pas ouv., fermé, loi, bougé, pas ferm., attente ouv., attente ferm.} */
            double *tv = PD(0), *slot = PD(1), c[9];
            if (!cmd_read(slot, 9, c)) break;                          /* écriture en cours : on garde la position, bougé inchangé */
            double t = tv[0], tgt = c[1];
            if (tgt != tv[1]) {                                        /* nouvel ordre : arme l'attente de SON sens */
                tv[1] = tgt;
                tv[2] = tgt > t ? c[7] : (tgt < t ? c[8] : 0.0);
            }
            if (t == tgt) { tv[2] = 0.0; slot[5] = 0.0; break; }
            if (tv[2] > 0.0) { tv[2] -= 1.0; slot[5] = 0.0; break; }  /* attente : la position ne bouge pas */
            double step = tgt > t ? c[2] : c[6];
            t = tgt > t ? (t + step < tgt ? t + step : tgt) : (t - step > tgt ? t - step : tgt);
            if (fabs(t - tgt) < 1e-9) t = tgt;                         /* 1 − 10 × 0,1 ≠ 0 en flottant : sans cela, un bloc de trop */
            tv[0] = t;
            slot[5] = 1.0;
            break;
        }
        case OP_AFV_APPLY: {                   /* p0 commande AFV, p1 position, p2 gain du fader, p3 double[3] {base, génération, appliquée} */
            const double *slot = PD(0), *fb = PD(3);
            double *g = PD(2), *ap = PD(3) + 2, t = *PD(1), c[5];
            double gen;
            __atomic_load(&fb[1], &gen, __ATOMIC_ACQUIRE);
            if (!(slot[5] != 0.0 || gen != *ap) || !cmd_read(slot, 5, c)) break;
            /* miroir EXACT de console_model.afv_curve / afv_gain : mêmes opérations, même ordre, libm des deux côtés */
            const double PI_ = 3.14159265358979323846;
            int shape = (int)c[4];
            double f = shape == 1 ? t : shape == 2 ? sin(t * (PI_ / 2.0)) : shape == 3 ? 0.5 * (1.0 - cos(PI_ * t)) : t * t;
            double lay = t >= 1.0 ? 1.0 : c[3] + (1.0 - c[3]) * f;
            g[1] = fb[0] * lay;
            *ap = gen;
            break;
        }
        case OP_INS_GATE: {                    /* i1 flux (-1 = aucun), i2 canaux requis ; p0 poids {cur,cible}, p1 « on » (double) */
            int f = o->i[1];
            int ok = f >= 0 && flow_ptr[f] && flow_rows[f] >= o->i[2];
            PD(0)[1] = (ok && *PD(1) != 0.0) ? 1.0 : 0.0;
            break;
        }
        case OP_DEADLINE: {                    /* i1 budget (ns) ; p0 int64 échéance commune */
            struct timespec ts;
            clock_gettime(CLOCK_MONOTONIC, &ts);
            *(int64_t *)(uintptr_t)o->p[0] = (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec + o->i[1];
            break;
        }
        case OP_AM_DETECT: {                   /* i1 nb canaux ; p0 tampon, p1 énergie du membre (double) */
            double e = 0.0;
            for (int c = 0; c < o->i[1]; c++) e += dsp_sumsq(PF(0) + (size_t)c * B, B);
            *PD(1) = e;
            break;
        }
        case OP_AUTOMIX:                       /* i1 n ; p0 énergies (2n), p1 comptes, p2 poids, p3 prm, p4 niveaux, p5 gains */
            dsp_automix(o->i[1], PD(0), PD(1), PD(2), PD(3), PD(4), (const uint64_t *)(uintptr_t)o->p[5]);
            break;
        case OP_PLUGIN:                        /* i1 nb canaux ; p0 tampon, p1 segment, p2 pst, p3 échéance commune,
                                                  p4 sec retardé de la latence déclarée (0 = latence nulle) */
            if (dsp_plugin_run((uint8_t *)(uintptr_t)o->p[1], (int64_t *)(uintptr_t)o->p[2], PF(0), PF(0) + B,
                               o->i[1], B, (const int64_t *)(uintptr_t)o->p[3]) != PLUG_OK && o->p[4])
                memcpy(PF(0), PF(4), (size_t)o->i[1] * B * sizeof(float));   /* sec : la latence est TENUE */
            break;
        default:
            return -(1 + k);
        }
    }
    return 0;
}
