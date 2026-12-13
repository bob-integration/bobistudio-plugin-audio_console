// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* audio_dsp.c — noyau DSP de la console audio (plugin audio_console, lot 2.2).
 *
 * C11, glibc/libm seulement, sans OpenMP. Audio = float32, 48 kHz, traité par blocs.
 * RÈGLE : aucun état en statique C. Tout l'état (mémoire de filtre, enveloppe, anneaux, phase,
 * graine) vit dans des tableaux possédés par l'appelant (numpy float64 / float32), afin que la
 * console conserve l'état d'un module à travers une reconfiguration à chaud (par id) et traite
 * autant d'instances qu'il en faut avec une seule copie du code.
 * Entrées/sorties de signal : float32. États et coefficients : double (un biquad passe-haut à
 * 80 Hz en float32 se dégrade ; le coût du double est négligeable ici).
 * Les fonctions « in -> out » acceptent in == out (traitement en place).
 */
#include <math.h>
#include <stdint.h>
#include <string.h>
#if defined(__SSE__) || defined(__x86_64__)
#include <xmmintrin.h>
#endif

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif
#define DSP_FS 48000.0
#define DSP_ABI 9   /* 2 : + dsp_plan_run ; 3 : + accumulateurs de bus float64, témoin de dépassement, FTZ/DAZ ;
                       4 : + dsp_xfade (bypass de module), mesures par canal, PFL/écoute, ordre (talkback) ;
                       5 : + dsp_mono_xfade (contrôle MONO du moniteur d'écoute) ;
                       6 : + détecteurs séparés dsp_comp_det / dsp_gate_det, dsp_absmax2, dsp_mulg, dsp_ms_decode
                           (lien stéréo des dynamiques, key / sidechain, mode d'entrée M/S — 0.4.42) ;
                       7 : + fil audio en C dans la même bibliothèque (audio_rt_*, mxl_rt_*, talk_jitter_*, rt_*),
                           R128 sans verrou (boîte aux lettres dsp_r128_post / dsp_r128_acked, lecture seqlock) — 0.4.55 ;
                       8 : + dsp_duck_det (ducker : profondeur fixe pilotée par un key — 0.4.70) ;
                       9 : + dsp_limtp (limiteur true peak — 0.4.103) */
#define LOG2_10_OVER_20 0.16609640474436813 /* 10^(x/20) = 2^(x * ce facteur) */
#define DB_PER_LOG2 6.020599913279624       /* 20*log10(v) = 6.0206 * log2(v) */

int dsp_abi_version(void) { return DSP_ABI; }

static inline double flush_tiny(double v) { return (fabs(v) < 1e-30) ? 0.0 : v; }
static inline float db_to_lin(float db) { return exp2f(db * (float)LOG2_10_OVER_20); }
static inline float lin_to_db(float v) { return (float)DB_PER_LOG2 * log2f(v + 1e-20f); }
/* coefficient de lissage exponentiel : atteint 63 % de l'écart en `ms` millisecondes */
static inline double tau_coef(double ms) {
    if (ms <= 0.0) return 0.0;
    return exp(-1.0 / (ms * 1e-3 * DSP_FS));
}

/* ---------------------------------------------------------------- biquad (TDF-II) */
/* c = {b0,b1,b2,a1,a2} normalisés (a0 = 1) ; z = {z1,z2} (état). */
void dsp_biquad(const float *in, float *out, int n, const double *c, double *z) {
    const double b0 = c[0], b1 = c[1], b2 = c[2], a1 = c[3], a2 = c[4];
    double z1 = z[0], z2 = z[1];
    for (int i = 0; i < n; i++) {
        double x = in[i];
        double y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        out[i] = (float)y;
    }
    z[0] = flush_tiny(z1);
    z[1] = flush_tiny(z2);
}

/* k biquads en cascade (EQ 4 bandes = k 4) ; c = 5*k, z = 2*k. */
void dsp_biquad_chain(const float *in, float *out, int n, const double *c, double *z, int k) {
    if (in != out) memcpy(out, in, (size_t)n * sizeof(float));
    for (int s = 0; s < k; s++) dsp_biquad(out, out, n, c + 5 * s, z + 2 * s);
}

/* ---------------------------------------------------------------- gains, sommes */
/* gain linéaire g0 -> g1 sur le bloc : g(i) = g0 + (g1-g0)*(i+1)/n.
 * Dernier échantillon = g1 exactement, premier = g0 + un pas ; le bloc suivant repart de g1 :
 * pas de marche ni de doublon à la jointure. */
void dsp_gain_ramp(const float *in, float *out, int n, float g0, float g1) {
    const float step = (g1 - g0) / (float)n;
    for (int i = 0; i < n; i++) out[i] = in[i] * (g0 + step * (float)(i + 1));
}

/* Bypass d'un module : fondu enchaîné traité -> sec sur le bloc. `io` = sortie du module (traitée,
 * écrasée), `dry` = le signal sec ALIGNÉ (même latence que le traité). a(i) = w0 + (w1-w0)*(i+1)/n est
 * le poids du TRAITÉ (1 = actif, 0 = bypassé) ; même rampe que dsp_gain_ramp : dernier échantillon = w1
 * exactement. Bypass établi (w0 == w1 == 0) : copie du sec, SANS multiplier le traité par 0 (un
 * NaN/inf parti dans l'état d'un module bypassé ne sort pas : 0*NaN = NaN). */
void dsp_xfade(float *io, const float *dry, int n, float w0, float w1) {
    if (w0 == 0.0f && w1 == 0.0f) { memcpy(io, dry, (size_t)n * sizeof(float)); return; }
    const float step = (w1 - w0) / (float)n;
    for (int i = 0; i < n; i++) {
        const float a = w0 + step * (float)(i + 1);
        io[i] = io[i] * a + dry[i] * (1.0f - a);
    }
}

/* Moniteur MONO (bus d'écoute stéréo, en place) : s = k·(L+R) ; chaque canal passe de lui-même à s par un
 * fondu enchaîné de poids m(i) = m0 + (m1-m0)*(i+1)/n (même rampe que dsp_gain_ramp : dernier échantillon =
 * m1 exactement). Mono établi (m == 1) : sortie = s EXACTE ; stéréo établi (m0 == m1 == 0) : rien n'est touché
 * (pas même une multiplication par 1 : un NaN reste où il est). k = 2^-1/2 (loi −3 dB du moteur). */
void dsp_mono_xfade(float *l, float *r, int n, float m0, float m1, float k) {
    if (m0 == 0.0f && m1 == 0.0f) return;
    const float step = (m1 - m0) / (float)n;
    for (int i = 0; i < n; i++) {
        const float m = m0 + step * (float)(i + 1);
        const float s = k * (l[i] + r[i]);
        const float a = 1.0f - m;
        l[i] = l[i] * a + s * m;
        r[i] = r[i] * a + s * m;
    }
}

/* out += g * in avec gain en rampe : la primitive de sommation d'un bus. */
void dsp_mix_add(const float *in, float *out, int n, float g0, float g1) {
    const float step = (g1 - g0) / (float)n;
    for (int i = 0; i < n; i++) out[i] += in[i] * (g0 + step * (float)(i + 1));
}


/* ---- accumulation de bus en float64 (CONSOLE_AUDIO.md « Qualité du summing », point 3).
 * Le produit signal·gain et la somme se font en double ; un SEUL arrondi vers float32, à la sortie
 * du bus (dsp_f64_to_f32). Le gain en rampe garde sa forme float de dsp_mix_add (même rampe). */
void dsp_mix_add64(const float *in, double *out, int n, float g0, float g1) {
    const float step = (g1 - g0) / (float)n;
    for (int i = 0; i < n; i++) out[i] += (double)in[i] * (double)(g0 + step * (float)(i + 1));
}
void dsp_acc_add(const double *in, double *out, int n) {
    for (int i = 0; i < n; i++) out[i] += in[i];
}
/* N-1 en double : out = (float)(somme - g·contribution), un seul arrondi. */
void dsp_sub_gain64(const double *sum, const double *contrib, float *out, int n, float g0, float g1) {
    const float step = (g1 - g0) / (float)n;
    for (int i = 0; i < n; i++) out[i] = (float)(sum[i] - contrib[i] * (double)(g0 + step * (float)(i + 1)));
}
void dsp_f64_to_f32(const double *in, float *out, int n) {
    for (int i = 0; i < n; i++) out[i] = (float)in[i];
}

/* N-1 : out = somme - g * contribution (g en rampe, la même que celle ajoutée au bus). */
void dsp_sub_gain(const float *sum, const float *contrib, float *out, int n, float g0, float g1) {
    const float step = (g1 - g0) / (float)n;
    for (int i = 0; i < n; i++) out[i] = sum[i] - contrib[i] * (g0 + step * (float)(i + 1));
}

/* ---------------------------------------------------------------- compresseur */
/* p = {seuil_dB, ratio, genou_dB, attaque_ms, relâche_ms, makeup_dB, relâche_détecteur_ms}
 * st = {enveloppe, réduction_lissée_dB, réduction_max_du_bloc_dB, réservé}
 * Détecteur crête (attaque instantanée, décroissance exponentielle), courbe statique à genou doux,
 * réduction (dB, >= 0) lissée en attaque/relâche dans le domaine dB. */
void dsp_comp(const float *in, float *out, int n, const double *p, double *st) {
    const float thr = (float)p[0], ratio = (float)p[1], knee = (float)p[2];
    const double ca = tau_coef(p[3]), cr = tau_coef(p[4]), cd = tau_coef(p[6]);
    const float makeup = (float)p[5];
    const float slope = 1.0f / ratio - 1.0f;
    double env = st[0], gr = st[1], grmax = 0.0;
    for (int i = 0; i < n; i++) {
        float x = in[i];
        double ax = fabs((double)x);
        env = (ax > env) ? ax : env * cd;
        float lvl = lin_to_db((float)env);
        float over = lvl - thr, red;
        if (2.0f * over <= -knee) red = 0.0f;
        else if (2.0f * fabsf(over) < knee) {
            float t = over + 0.5f * knee;
            red = -slope * t * t / (2.0f * knee);   /* = lvl - sortie (>= 0) */
        } else red = -slope * over;
        double c = (red > gr) ? ca : cr;
        gr = c * gr + (1.0 - c) * red;
        if (gr > grmax) grmax = gr;
        out[i] = x * db_to_lin(makeup - (float)gr);
    }
    st[0] = flush_tiny(env);
    st[1] = flush_tiny(gr);
    st[2] = grmax;
}

/* ---------------------------------------------------------------- gate */
/* p = {seuil_dB, plage_dB (>0, atténuation fermée), attaque_ms, tenue_ms, relâche_ms,
 *      relâche_détecteur_ms}
 * st = {enveloppe, gain_dB (<= 0), compteur_de_tenue, atténuation_min_du_bloc_dB}
 * Init conseillée : gain_dB = -plage (porte fermée). */
void dsp_gate(const float *in, float *out, int n, const double *p, double *st) {
    const float thr = (float)p[0];
    const double range = p[1], ca = tau_coef(p[2]), cr = tau_coef(p[4]), cd = tau_coef(p[5]);
    const double hold_n = p[3] * 1e-3 * DSP_FS;
    double env = st[0], g = st[1], hold = st[2], gmin = 0.0;
    for (int i = 0; i < n; i++) {
        float x = in[i];
        double ax = fabs((double)x);
        env = (ax > env) ? ax : env * cd;
        float lvl = lin_to_db((float)env);
        double target;
        if (lvl > thr) { hold = hold_n; target = 0.0; }
        else if (hold > 0.0) { hold -= 1.0; target = 0.0; }
        else target = -range;
        double c = (target > g) ? ca : cr;
        g = c * g + (1.0 - c) * target;
        if (g < gmin) gmin = g;
        out[i] = x * db_to_lin((float)g);
    }
    st[0] = flush_tiny(env);
    st[1] = g;                         /* reste négatif ou nul : pas de dénormal à craindre */
    st[2] = hold;
    st[3] = gmin;
}

/* ---------------------------------------------------------------- détecteurs séparés (0.4.42) */
/* Mêmes lois que dsp_comp / dsp_gate, mais le DÉTECTEUR lit `key` et le gain linéaire par échantillon
 * est écrit dans `g` au lieu d'être appliqué : un détecteur commun aux deux canaux d'une tranche stéréo
 * (lien : key = max(|G|, |D|)) ou un signal de commande externe (key / sidechain). dsp_mulg l'applique.
 * dsp_comp / dsp_gate restent tels quels (chemin historique, résultats inchangés au bit). */
void dsp_comp_det(const float *key, float *g, int n, const double *p, double *st) {
    const float thr = (float)p[0], ratio = (float)p[1], knee = (float)p[2];
    const double ca = tau_coef(p[3]), cr = tau_coef(p[4]), cd = tau_coef(p[6]);
    const float makeup = (float)p[5];
    const float slope = 1.0f / ratio - 1.0f;
    double env = st[0], gr = st[1], grmax = 0.0;
    for (int i = 0; i < n; i++) {
        double ax = fabs((double)key[i]);
        env = (ax > env) ? ax : env * cd;
        float lvl = lin_to_db((float)env);
        float over = lvl - thr, red;
        if (2.0f * over <= -knee) red = 0.0f;
        else if (2.0f * fabsf(over) < knee) {
            float t = over + 0.5f * knee;
            red = -slope * t * t / (2.0f * knee);
        } else red = -slope * over;
        double c = (red > gr) ? ca : cr;
        gr = c * gr + (1.0 - c) * red;
        if (gr > grmax) grmax = gr;
        g[i] = db_to_lin(makeup - (float)gr);
    }
    st[0] = flush_tiny(env);
    st[1] = flush_tiny(gr);
    st[2] = grmax;
}

void dsp_gate_det(const float *key, float *gout, int n, const double *p, double *st) {
    const float thr = (float)p[0];
    const double range = p[1], ca = tau_coef(p[2]), cr = tau_coef(p[4]), cd = tau_coef(p[5]);
    const double hold_n = p[3] * 1e-3 * DSP_FS;
    double env = st[0], g = st[1], hold = st[2], gmin = 0.0;
    for (int i = 0; i < n; i++) {
        double ax = fabs((double)key[i]);
        env = (ax > env) ? ax : env * cd;
        float lvl = lin_to_db((float)env);
        double target;
        if (lvl > thr) { hold = hold_n; target = 0.0; }
        else if (hold > 0.0) { hold -= 1.0; target = 0.0; }
        else target = -range;
        double c = (target > g) ? ca : cr;
        g = c * g + (1.0 - c) * target;
        if (g < gmin) gmin = g;
        gout[i] = db_to_lin((float)g);
    }
    st[0] = flush_tiny(env);
    st[1] = g;
    st[2] = hold;
    st[3] = gmin;
}

/* Ducker (0.4.70) : l'INVERSE d'un gate. Quand le KEY dépasse le seuil (ou pendant le maintien qui suit), le gain
 * descend vers −profondeur ; sinon il remonte vers 0 dB. Ce n'est pas un compresseur : l'atténuation est FIXE, elle
 * ne dépend pas de l'excès du key sur le seuil. Le gain est lissé dans le domaine dB : `attaque` pour descendre
 * (le key arrive), `relâche` pour remonter (le key s'est tu et le maintien est écoulé).
 * p = {seuil_dB, profondeur_dB (> 0), attaque_ms, maintien_ms, relâche_ms, relâche_détecteur_ms}
 * st = {enveloppe, gain_dB (<= 0), compteur_de_maintien, atténuation_min_du_bloc_dB}
 * Init : tout à 0 (pas d'atténuation au départ — un ducker ne doit pas couper la musique en démarrant). */
void dsp_duck_det(const float *key, float *gout, int n, const double *p, double *st) {
    const float thr = (float)p[0];
    const double depth = p[1], ca = tau_coef(p[2]), cr = tau_coef(p[4]), cd = tau_coef(p[5]);
    const double hold_n = p[3] * 1e-3 * DSP_FS;
    double env = st[0], g = st[1], hold = st[2], gmin = 0.0;
    for (int i = 0; i < n; i++) {
        double ax = fabs((double)key[i]);
        env = (ax > env) ? ax : env * cd;
        float lvl = lin_to_db((float)env);
        double target;
        if (lvl > thr) { hold = hold_n; target = -depth; }
        else if (hold > 0.0) { hold -= 1.0; target = -depth; }
        else target = 0.0;
        double c = (target < g) ? ca : cr;
        g = c * g + (1.0 - c) * target;
        if (g < gmin) gmin = g;
        gout[i] = db_to_lin((float)g);
    }
    st[0] = flush_tiny(env);
    st[1] = flush_tiny(g);             /* remonte vers 0 : la queue de l'exponentielle serait dénormale */
    st[2] = hold;
    st[3] = gmin;
}

/* out = max(|a|, |b|) : la commande d'un détecteur lié sur deux canaux */
void dsp_absmax2(const float *a, const float *b, float *out, int n) {
    for (int i = 0; i < n; i++) { float x = fabsf(a[i]), y = fabsf(b[i]); out[i] = x > y ? x : y; }
}

/* x *= g, échantillon par échantillon */
void dsp_mulg(float *x, const float *g, int n) {
    for (int i = 0; i < n; i++) x[i] *= g[i];
}

/* M/S -> G/D : la rangée l porte M, r porte S ; l = (M + S)·k, r = (M − S)·k */
void dsp_ms_decode(float *l, float *r, int n, float k) {
    for (int i = 0; i < n; i++) { float m = l[i], s = r[i]; l[i] = (m + s) * k; r[i] = (m - s) * k; }
}

/* ---------------------------------------------------------------- limiteur à anticipation */
/* Latence = L échantillons. Garantie : |sortie| <= plafond, partout.
 * Principe : g_t[k] = min(1, plafond/|x[k]|) ; m[i] = min de g_t sur les L+1 derniers ; r[i] =
 * min(m[i], retour exponentiel de r[i-1] vers 1) (= relâche) ; gain = moyenne glissante de r sur
 * L+1 valeurs. Chaque r[j] du terme est <= m[j] <= g_t[échantillon sorti] (la fenêtre de m[j]
 * contient cet échantillon), donc gain <= g_t : le plafond tient, et le gain descend en rampe
 * douce sur L échantillons avant la crête. Un écrêtage final absorbe l'arrondi flottant.
 * État (doubles, taille 5 + 3*(L+1), cf. dsp_limiter_state_size) :
 *   [0] position  [1] r précédent  [2] somme glissante  [3] gain min du bloc (linéaire)
 *   [4] nombre d'échantillons où l'écrêtage de sécurité a mordu (doit rester 0 : sinon l'algorithme
 *   ne tenait pas le plafond seul)
 *   puis anneau audio (L+1), anneau g_t (L+1), anneau r (L+1). */
int dsp_limiter_state_size(int L) { return 5 + 3 * (L + 1); }
int dsp_limiter_latency(int L) { return L; }

void dsp_limiter_init(double *st, int L) {
    const int R = L + 1;
    st[0] = 0; st[1] = 1.0; st[2] = (double)R; st[3] = 1.0; st[4] = 0;
    for (int i = 0; i < R; i++) { st[5 + i] = 0.0; st[5 + R + i] = 1.0; st[5 + 2 * R + i] = 1.0; }
}

/* p = {plafond_lin, relâche_ms} */
void dsp_limiter(const float *in, float *out, int n, int L, const double *p, double *st) {
    const int R = L + 1;
    const double ceil_ = p[0], cr = tau_coef(p[1]);
    double *au = st + 5, *gt = st + 5 + R, *rr = st + 5 + 2 * R;
    int pos = (int)st[0];
    double rprev = st[1], sum = st[2], gmin = 1.0, clamped = st[4];
    for (int i = 0; i < n; i++) {
        double x = in[i], ax = fabs(x);
        au[pos] = x;
        gt[pos] = (ax > ceil_) ? ceil_ / ax : 1.0;
        double m = gt[0];
        for (int k = 1; k < R; k++) if (gt[k] < m) m = gt[k];
        double rec = 1.0 - cr * (1.0 - rprev);      /* retour exponentiel vers 1 */
        double r = (m < rec) ? m : rec;
        rprev = r;
        sum += r - rr[pos];
        rr[pos] = r;
        double g = sum / (double)R;
        if (g > 1.0) g = 1.0;
        if (g < gmin) gmin = g;
        int rd = pos + 1; if (rd >= R) rd = 0;      /* échantillon x[n-L] */
        double y = au[rd] * g;
        if (fabs(y) > ceil_ * (1.0 + 1e-6)) clamped += 1.0;   /* ne doit JAMAIS arriver */
        if (y > ceil_) y = ceil_; else if (y < -ceil_) y = -ceil_;
        out[i] = (float)y;
        pos = rd;                                   /* = (pos+1) % R */
    }
    st[0] = (double)pos; st[1] = rprev; st[2] = sum; st[3] = gmin; st[4] = clamped;
}

/* ---------------------------------------------------------------- retard */
/* ring : float[size], pos : int32[1] (état). 0 <= delay < size. */
void dsp_delay(const float *in, float *out, int n, float *ring, int size, int delay, int32_t *pos) {
    int p = pos[0];
    for (int i = 0; i < n; i++) {
        float x = in[i];
        ring[p] = x;
        int rd = p - delay; if (rd < 0) rd += size;
        out[i] = ring[rd];
        if (++p >= size) p = 0;
    }
    pos[0] = p;
}

/* ---------------------------------------------------------------- limiteur true peak (0.4.103) */
/* Plafond en dBTP : la crête VRAIE de la sortie (le signal reconstruit entre les échantillons, UIT-R BS.1770)
 * reste sous le plafond. Le limiteur à crête d'échantillon (dsp_limiter, plus haut) laisse passer des crêtes
 * inter-échantillons jusqu'à +3 dB (sinus à fs/4 déphasé de 45°) ; celui-ci les voit.
 *
 * FILTRE — un banc polyphase ×4 de 65 × 4 coefficients (TP_H), conçu aux moindres carrés :
 *   - phase 0 = la SORTIE audio elle-même : un passe-bas à phase linéaire (plat à ±0,025 dB jusqu'à 20 kHz,
 *     −3,3 dB à 21 kHz, −20 dB à 22 kHz, < −86 dB au-delà de 23 kHz), retard TP_DH = 32 échantillons ;
 *   - phases 1/4, 2/4, 3/4 = l'interpolation de CE signal filtré aux instants intermédiaires : chacune approche
 *     A0(ω)·e^{-jω(32 - q/4)} sur TOUTE la bande 0-24 kHz (erreur absolue < 9e-4 de la pleine échelle).
 *   Pourquoi un passe-bas dans le trajet : aucun interpolateur court ne reconstruit une composante proche de
 *   Nyquist (22-24 kHz) — sa valeur entre les échantillons dépend de queues de sinc arbitrairement longues. Mesuré
 *   sur bruit blanc pleine bande : un détecteur ×4 sans passe-bas (32 coefficients par phase) sous-lit la crête
 *   vraie de 1,6 dB, un de 64 encore de 1,2 dB. En retirant d'abord ce qu'il ne sait pas mesurer, le limiteur
 *   mesure exactement ce qu'il sort. Ce qui disparaît (au-dessus de 21 kHz) n'est conservé par aucun codec
 *   d'émission.
 *   Pourquoi pas le filtre de l'annexe 2 de BS.1770-4 (4 × 12) : ses phases tombent à 1/8, 3/8, 5/8, 7/8
 *   d'échantillon (jamais sur l'échantillon) et deux ont un gain continu de 0,973 : il sous-lit jusqu'à 0,24 dB
 *   même en basse fréquence, et beaucoup plus près de Nyquist. Il suffit à un mètre ; un limiteur qui garantit
 *   un plafond ne peut pas s'appuyer sur un détecteur qui sous-lit.
 * AFFINAGE PARABOLIQUE : chaque maximum local de |u| sur la grille ×4 est remplacé par le sommet de la parabole
 *   qui passe par ses deux voisins. La grille ×4 seule manque le sommet de 0,47 dB au pire à 20 kHz (0,4 dB sur
 *   bruit) ; le sommet est toujours >= le point de grille (la mesure reste >= celle d'un mètre ×4) et l'écart
 *   résiduel tombe à 0,05 dB.
 *   L'enveloppe d'un échantillon m couvre les deux intervalles qui le bordent : e[m] = max sur [m-1, m+1[.
 *
 * GAIN — le noyau de dsp_limiter (minimum glissant sur L+1, relâche exponentielle, moyenne glissante), avec :
 *   - un PALIER de K échantillons avant chaque crête : la moyenne porte sur les L-K+1 derniers r au lieu de L+1.
 *     Chaque r[j] moyenné (j dans [q+K, q+L]) a une fenêtre de minimum [j-L, j] qui contient tout [q, q+K] :
 *     le gain de l'échantillon q est <= la cible de chaque échantillon de [q, q+K]. Les voisins qui pèsent dans la
 *     reconstruction d'une crête portent donc le même gain qu'elle, au lieu de finir une rampe dessus ;
 *   - une MARGE fixe (TP_MARGIN_DB) sur le plafond visé : elle couvre l'erreur résiduelle du détecteur
 *     (interpolation + parabole, ~0,05 dB) et ce que le gain ajoute lui-même — appliquer un gain variable crée
 *     des bandes latérales (modulation d'amplitude), la reconstruction de g·x n'est pas exactement g·(celle de x).
 *     Valeur tenue par tests/verif_console_limtp.py contre un détecteur INDÉPENDANT (interpolation FFT ×8).
 * Latence = L + TP_DELAY (anticipation + retard du filtre + 1 : l'affinage d'un intervalle attend le premier
 *   point du suivant). L'audio est filtré même sans réduction : le module n'est pas transparent au-dessus de 20 kHz.
 * État (doubles, cf. dsp_limtp_state_size) :
 *   [0] position (anneaux L+1)  [1] r précédent  [2] somme glissante  [3] gain min du bloc (linéaire)
 *   [4] écrêtages de sécurité à la crête d'échantillon (doit rester 0)  [5] position de l'historique du filtre
 *   [6] position anneau r  [7] enveloppe de l'intervalle d'avant  [8..11] points de l'intervalle précédent
 *   [12] point 3/4 de l'intervalle d'avant  [13] tête de la file du minimum  [14] sa longueur  [15] compteur ;
 *   puis historique du filtre (2*TP_N), anneau audio (L+1), anneau r (L+1), file du minimum glissant : valeurs
 *   (L+1) et numéros d'échantillon (L+1). */
#define TP_N 65                  /* coefficients par phase */
#define TP_DH 32                 /* retard du filtre (phase 0 symétrique) */
#define TP_DELAY (TP_DH + 1)
#define TP_K 4                   /* palier avant la crête (échantillons), borné par L/2 */
#define TP_MARGIN_DB 0.1
#define TP_HDR 16
/* TP_H[k][q] : coefficient de la phase q (point c + q/4) sur l'entrée x[n-k] */
static const double TP_H[TP_N][4] = {
    {0.00023310874758489773, 3.4473981502718456e-05, -0.00021316870726707232, -0.00039949522726992573},
    {-0.00042256793821027899, -0.0002425800480542889, 8.6246270973505679e-05, 0.00042602694829355081},
    {0.00061021494981748994, 0.00052280840176401056, 0.00016461437123432843, -0.000328399784247424},
    {-0.00073240408621632561, -0.00083450140423622921, -0.00054075992660054806, 5.9568695305337038e-05},
    {0.00071254879776434105, 0.0011033280340246865, 0.0010042206000111728, 0.0003997922974038684},
    {-0.000477580573122415, -0.0012309315559160469, -0.0014744426225472493, -0.0010259240236509745},
    {-2.2015946096621414e-05, 0.0011108808182083707, 0.0018323021118984845, 0.0017411840088384228},
    {0.0007896708485607834, -0.00065301518287683158, -0.0019353501061507294, -0.0024127384250550894},
    {-0.0017651496644594776, -0.00018921429325249872, 0.0016429467499142758, 0.0028636458013919439},
    {0.0028147000740362735, 0.0013914629046038601, -0.00084973261576872308, -0.002897712644854257},
    {-0.0037361202418540731, -0.0028397193350568756, -0.00047895110082454839, 0.0023361536013805778},
    {0.0042789883748674956, 0.0043241128329508799, 0.0022755016319143083, -0.001061707458564716},
    {-0.0041825544076542348, -0.0055522459812677658, -0.0043512457559739624, -0.00093732036316589509},
    {0.0032252879344552496, 0.0061819837294918023, 0.0063961158604176338, 0.0035316350361399712},
    {-0.0012818295149146161, -0.0058742804466127493, -0.0080026235544815028, -0.0064334082390604778},
    {-0.001624610226109862, 0.0043583308766226708, 0.0087139166355600234, 0.0092036654483829972},
    {0.005282460516210119, -0.0015020493720464753, -0.0080936708213350389, -0.011288947162333272},
    {-0.0092771280788785139, -0.0026258163434266651, 0.0058087215810597725, 0.012086428341382502},
    {0.013006249391351393, 0.0077118888834072294, -0.0017141338030375597, -0.011032151036826185},
    {-0.015730364137409095, -0.013185281121481627, -0.0040738922218473504, 0.0077017023733747083},
    {0.01665387563145803, 0.018240040606707367, 0.011129053327612326, -0.0019099046589135318},
    {-0.015030465048566829, -0.021895868816059455, -0.018700956946897301, -0.0062055712646077177},
    {0.01027698928366913, 0.023088785742994528, 0.025738900422056774, 0.016129232855942879},
    {-0.0020817207948791022, -0.020780234345007392, -0.030950045529891057, -0.026949065896080274},
    {-0.0095130751168026606, 0.014061153876395255, 0.03287454435282755, 0.037371170626873562},
    {0.024067011683240325, -0.0022228678850576, -0.029945052062469932, -0.045748220242526061},
    {-0.04074893232903648, -0.015253504717235904, 0.020461842459636802, 0.05006738926090825},
    {0.058396704017473877, 0.038876118581615687, -0.0023278027527620093, -0.047754237316854589},
    {-0.075627488555363109, -0.069732486783363162, -0.027925361577022051, 0.0348303266306145},
    {0.090983629477675382, 0.11139256838282627, 0.078715445008168461, -0.0023924434826236851},
    {-0.10309815118260657, -0.17814811709227193, -0.18152020169125294, -0.084485301995895448},
    {0.1108551771783567, 0.36823063979512088, 0.62612872044354373, 0.81644269822027993},
    {0.88647456234067523, 0.81644264641109465, 0.62612867649787574, 0.36823061699647552},
    {0.1108551771783567, -0.084485279197249713, -0.18152015774558505, -0.17814806528308691},
    {-0.10309815118260657, -0.0023924952918092379, 0.078715401062500578, 0.11139254558418038},
    {0.090983629477675382, 0.034830349429260374, -0.027925317631353794, -0.06973243497417736},
    {-0.075627488555363109, -0.047754289126040211, -0.0023278466984302248, 0.038876095782969577},
    {0.058396704017473877, 0.050067412059554131, 0.02046188640530508, -0.0152534529080499},
    {-0.04074893232903648, -0.045748272051711766, -0.029945096008137828, -0.0022228906837033907},
    {0.024067011683240325, 0.037371193425519734, 0.032874588298496085, 0.014061205685581134},
    {-0.0095130751168026606, -0.026949117705265764, -0.030950089475559134, -0.020780257143653599},
    {-0.0020817207948791022, 0.01612925565458867, 0.02573894436772485, 0.023088837552180469},
    {0.01027698928366913, -0.0062056230737936105, -0.018701000892565552, -0.021895891614705523},
    {-0.015030465048566829, -0.0019098818602678869, 0.011129097273280236, 0.018240092415892806},
    {0.01665387563145803, 0.0077016505641887001, -0.0040739361675156682, -0.013185303920127789},
    {-0.015730364137409095, -0.011032128238180172, -0.0017140898573690944, 0.0077119406925930112},
    {0.013006249391351393, 0.01208637653219672, 0.0058086776353915848, -0.0026258391420726501},
    {-0.0092771280788785139, -0.011288924363687308, -0.008093626875666976, -0.0015019975628611792},
    {0.005282460516210119, 0.0092036136391973611, 0.008713872689891447, 0.0043583080779766026},
    {-0.001624610226109862, -0.0064333854404141494, -0.0080025796088131693, -0.0058742286374272035},
    {-0.0012818295149146161, 0.0035315832269542102, 0.0063960719147492795, 0.0061819609308457757},
    {0.0032252879344552496, -0.00093729756451964297, -0.0043512018103054884, -0.0055521941720819146},
    {-0.0041825544076542348, -0.0010617592677501647, 0.0022754576862462905, 0.0043240900343049782},
    {0.0042789883748674956, 0.0023361764000262089, -0.00047890715515691573, -0.002839667525871753},
    {-0.0037361202418540731, -0.0028977644540399278, -0.00084977656143703229, 0.0013914401059579307},
    {0.0028147000740362735, 0.0028636686000378941, 0.0016429906955824497, -0.00018916248406680714},
    {-0.0017651496644594776, -0.0024127902342405277, -0.0019353940518187507, -0.0006530379815228235},
    {0.0007896708485607834, 0.0017412068074845466, 0.0018323460575669775, 0.0011109326273944092},
    {-2.2015946096621414e-05, -0.0010259758328368535, -0.0014744865682158603, -0.0012309543545620805},
    {-0.000477580573122415, 0.00039981509605005461, 0.0010042645456793814, 0.0011033798432101144},
    {0.00071254879776434105, 5.9516886119742596e-05, -0.00054080387226862481, -0.00083452420288229745},
    {-0.00073240408621632561, -0.00032837698560175127, 0.00016465831690240518, 0.00052286021094951479},
    {0.00061021494981748994, 0.00042597513910785922, 8.6202325305706484e-05, -0.00024260284670021837},
    {-0.00042256793821027899, -0.00039947242862400922, -0.00021312476159890403, 3.4525790688522129e-05},
    {0.00023310874758489773, 0.00031246119946492373, 0.00026503632545579747, 0.00013749863443016097}
};

static inline int tp_hold(int L) { int k = L / 2; return k < TP_K ? k : TP_K; }
int dsp_limtp_state_size(int L) { return TP_HDR + 2 * TP_N + 4 * (L + 1); }
int dsp_limtp_latency(int L) { return L + TP_DELAY; }
double dsp_limtp_margin_db(void) { return TP_MARGIN_DB; }

void dsp_limtp_init(double *st, int L) {
    const int R = L + 1;
    memset(st, 0, sizeof(double) * (size_t)dsp_limtp_state_size(L));
    st[1] = 1.0; st[2] = (double)(R - tp_hold(L)); st[3] = 1.0;
    double *rr = st + TP_HDR + 2 * TP_N + R;
    for (int i = 0; i < R; i++) rr[i] = 1.0;
}

/* sommet de la parabole par (-1, m), (0, c), (1, p) si c est un maximum local de |u| ; |c| sinon */
static inline double tp_refine(double m, double c, double p) {
    if (c < 0.0) { m = -m; c = -c; p = -p; }
    if (c >= m && c >= p) {
        double den = 2.0 * c - m - p;        /* >= |p - m| : la correction est bornée par |p - m| / 8 */
        if (den > 0.0) return c + (p - m) * (p - m) / (8.0 * den);
    }
    return c;
}

/* p = {plafond_lin, relâche_ms} */
void dsp_limtp(const float *in, float *out, int n, int L, const double *p, double *st) {
    const int R = L + 1, RA = R - tp_hold(L);
    const double ceil_ = p[0], aim = p[0] * exp2(-TP_MARGIN_DB * LOG2_10_OVER_20), cr = tau_coef(p[1]);
    double *hist = st + TP_HDR, *au = hist + 2 * TP_N, *rr = au + R, *dqv = rr + R, *dqi = dqv + R;
    int pos = (int)st[0], hp = (int)st[5], rp = (int)st[6], dh = (int)st[13], dn = (int)st[14];
    double rprev = st[1], sum = st[2], gmin = 1.0, clamped = st[4], aprev = st[7], seq = st[15];
    double q0 = st[8], q1 = st[9], q2 = st[10], q3 = st[11], pp3 = st[12];
    for (int i = 0; i < n; i++) {
        /* 1. banc polyphase : les 4 points de l'intervalle [c, c+1[, c = entrée d'il y a TP_DH.
         *    Les 4 phases forment un vecteur (TP_H[k][0..3]) ; 4 sommes partielles (k mod 4) au lieu d'une : la
         *    chaîne d'additions dépendantes est 4 fois plus courte (l'ordre de sommation est fixé, donc le
         *    résultat est reproductible au bit — pas de -ffast-math). */
        hist[hp] = in[i]; hist[hp + TP_N] = in[i];
        if (++hp >= TP_N) hp = 0;
        const double *w = hist + hp + TP_N - 1;   /* w[0] = l'entrée x[n], w[-k] = x[n-k] */
        double a0[4] = {0.0, 0.0, 0.0, 0.0}, a1[4] = {0.0, 0.0, 0.0, 0.0}, a2[4] = {0.0, 0.0, 0.0, 0.0},
               a3[4] = {0.0, 0.0, 0.0, 0.0}, v[4];
        int k = 0;
        for (; k + 3 < TP_N; k += 4) {
            const double s0 = w[-k], s1 = w[-k - 1], s2 = w[-k - 2], s3 = w[-k - 3];
            for (int q = 0; q < 4; q++) {
                a0[q] += TP_H[k][q] * s0; a1[q] += TP_H[k + 1][q] * s1;
                a2[q] += TP_H[k + 2][q] * s2; a3[q] += TP_H[k + 3][q] * s3;
            }
        }
        for (; k < TP_N; k++) { const double s = w[-k]; for (int q = 0; q < 4; q++) a0[q] += TP_H[k][q] * s; }
        for (int q = 0; q < 4; q++) v[q] = (a0[q] + a1[q]) + (a2[q] + a3[q]);
        /* 2. enveloppe de l'intervalle PRÉCÉDENT (c-1) : ses 4 points affinés, voisins compris */
        /*    Raccourci exact : l'affinage relève un point d'au plus 25 % (|p - m| / 8 <= c / 4) ; si 1,25 × le plus
         *    grand point reste sous la visée, la cible vaut 1 avec ou sans affinage (sortie identique au bit). */
        double a = fabs(q0), t;
        if (fabs(q1) > a) a = fabs(q1);
        if (fabs(q2) > a) a = fabs(q2);
        if (fabs(q3) > a) a = fabs(q3);
        if (a * 1.25 > aim) {
            a = tp_refine(pp3, q0, q1);
            t = tp_refine(q0, q1, q2); if (t > a) a = t;
            t = tp_refine(q1, q2, q3); if (t > a) a = t;
            t = tp_refine(q2, q3, v[0]); if (t > a) a = t;
        }
        const double xs = q0;                /* échantillon audio (filtré) c-1 */
        pp3 = q3; q0 = v[0]; q1 = v[1]; q2 = v[2]; q3 = v[3];
        double e = a > aprev ? a : aprev;    /* [c-2, c-1[ et [c-1, c[ */
        aprev = a;
        /* 3. gain : noyau de dsp_limiter (minimum glissant sur L+1 — ici par file monotone, O(1) amorti au lieu
         *    de O(L) —, relâche exponentielle, moyenne glissante sur L+1-K : palier de K avant la crête) */
        au[pos] = xs;
        const double gt = (e > aim) ? aim / e : 1.0;
        if (dn > 0 && dqi[dh] <= seq - (double)R) { if (++dh >= R) dh = 0; dn--; }   /* sorti de la fenêtre des L+1 */
        while (dn > 0) {                     /* retire de la queue tout ce qui n'est plus un minimum possible */
            int b = dh + dn - 1; if (b >= R) b -= R;
            if (dqv[b] < gt) break;
            dn--;
        }
        { int b = dh + dn; if (b >= R) b -= R; dqv[b] = gt; dqi[b] = seq; dn++; }   /* dn <= R : place assurée */
        seq += 1.0;
        const double m = dqv[dh];
        double rec = 1.0 - cr * (1.0 - rprev);
        double r = (m < rec) ? m : rec;
        rprev = r;
        sum += r - rr[rp];
        rr[rp] = r;
        if (++rp >= RA) rp = 0;
        double g = sum / (double)RA;
        if (g > 1.0) g = 1.0;
        if (g < gmin) gmin = g;
        int rd = pos + 1; if (rd >= R) rd = 0;
        double y = au[rd] * g;
        if (fabs(y) > ceil_ * (1.0 + 1e-6)) clamped += 1.0;   /* ne doit JAMAIS arriver (crête vraie >= crête d'échantillon) */
        if (y > ceil_) y = ceil_; else if (y < -ceil_) y = -ceil_;
        out[i] = (float)y;
        pos = rd;
    }
    st[0] = (double)pos; st[1] = rprev; st[2] = sum; st[3] = gmin; st[4] = clamped;
    st[5] = (double)hp; st[6] = (double)rp; st[7] = aprev;
    st[8] = q0; st[9] = q1; st[10] = q2; st[11] = q3; st[12] = pp3;
    st[13] = (double)dh; st[14] = (double)dn; st[15] = seq;
}

/* ---------------------------------------------------------------- pan / balance */
/* Loi −3 dB : pan in [-1,1] ; centre -> cos = sin = 0,7071. */
void dsp_pan_gains(float pan, float *gl, float *gr) {
    if (pan < -1.f) pan = -1.f; else if (pan > 1.f) pan = 1.f;
    const float a = (pan + 1.0f) * (float)(M_PI / 4.0);
    *gl = cosf(a); *gr = sinf(a);
}

/* Mono -> bus stéréo, en sommation : L += gl*g*in ; R += gr*g*in (pan et gain en rampe). */
void dsp_pan_mono_add(const float *in, float *l, float *r, int n,
                      float pan0, float pan1, float g0, float g1) {
    float l0, r0, l1, r1;
    dsp_pan_gains(pan0, &l0, &r0); dsp_pan_gains(pan1, &l1, &r1);
    const float sl = (l1 * g1 - l0 * g0) / (float)n, sr = (r1 * g1 - r0 * g0) / (float)n;
    for (int i = 0; i < n; i++) {
        float gl = l0 * g0 + sl * (float)(i + 1), gr = r0 * g0 + sr * (float)(i + 1);
        l[i] += in[i] * gl; r[i] += in[i] * gr;
    }
}


/* Variante à accumulateurs float64 (bus) de dsp_pan_mono_add. */
void dsp_pan_mono_add64(const float *in, double *l, double *r, int n,
                        float pan0, float pan1, float g0, float g1) {
    float l0, r0, l1, r1;
    dsp_pan_gains(pan0, &l0, &r0); dsp_pan_gains(pan1, &l1, &r1);
    const float sl = (l1 * g1 - l0 * g0) / (float)n, sr = (r1 * g1 - r0 * g0) / (float)n;
    for (int i = 0; i < n; i++) {
        float gl = l0 * g0 + sl * (float)(i + 1), gr = r0 * g0 + sr * (float)(i + 1);
        l[i] += (double)in[i] * (double)gl; r[i] += (double)in[i] * (double)gr;
    }
}

/* Balance d'une source stéréo (le côté dominant reste à 0 dB, l'autre est atténué en cosinus),
 * puis sommation au bus avec gain en rampe. bal in [-1,1] (+1 = tout à droite). */
void dsp_balance_add(const float *inl, const float *inr, float *l, float *r, int n,
                     float bal0, float bal1, float g0, float g1) {
    float a0l = 1.f, a0r = 1.f, a1l = 1.f, a1r = 1.f;
    const float h = (float)(M_PI / 2.0);
    if (bal0 > 0) a0l = cosf(bal0 * h); else a0r = cosf(-bal0 * h);
    if (bal1 > 0) a1l = cosf(bal1 * h); else a1r = cosf(-bal1 * h);
    const float sl = (a1l * g1 - a0l * g0) / (float)n, sr = (a1r * g1 - a0r * g0) / (float)n;
    for (int i = 0; i < n; i++) {
        l[i] += inl[i] * (a0l * g0 + sl * (float)(i + 1));
        r[i] += inr[i] * (a0r * g0 + sr * (float)(i + 1));
    }
}


/* Témoin de dépassement 0 dBFS (|x| > 1.0). slot = {total des échantillons > 0 dBFS depuis la
 * remise à zéro, drapeau « over » verrouillé, crête linéaire max, plus grand compte d'un appel}. */
void dsp_over(const float *in, int n, double *slot) {
    int c = 0;
    float m = 0.f;
    for (int i = 0; i < n; i++) { float a = fabsf(in[i]); if (a > 1.0f) c++; if (a > m) m = a; }
    slot[0] += (double)c;
    if (c > 0) slot[1] = 1.0;
    if ((double)m > slot[2]) slot[2] = (double)m;
    if ((double)c > slot[3]) slot[3] = (double)c;
}

/* FTZ/DAZ (point 6) : les dénormaux (queue de filtre/réverbe qui s'éteint) coûtent ~100 cycles
 * chacun. enter pose FTZ|DAZ sur le fil APPELANT et rend l'ancien registre ; leave le restaure
 * (rien ne fuit vers le reste du processus). Hors x86 / arm64 : sans effet (rend 0). */
uint32_t dsp_ftz_enter(void) {
#if defined(__SSE__) || defined(__x86_64__)
    uint32_t old = _mm_getcsr();
    _mm_setcsr(old | 0x8040u);
    return old;
#elif defined(__aarch64__)
    uint64_t old;
    __asm__ volatile("mrs %0, fpcr" : "=r"(old));
    __asm__ volatile("msr fpcr, %0" :: "r"(old | (1ull << 24)));
    return (uint32_t)old;
#else
    return 0;
#endif
}
void dsp_ftz_leave(uint32_t old) {
#if defined(__SSE__) || defined(__x86_64__)
    _mm_setcsr(old);
#elif defined(__aarch64__)
    uint64_t v = old;
    __asm__ volatile("msr fpcr, %0" :: "r"(v));
#else
    (void)old;
#endif
}

/* ---------------------------------------------------------------- mesure */
float dsp_peak(const float *in, int n) {
    float m = 0.f;
    for (int i = 0; i < n; i++) { float a = fabsf(in[i]); if (a > m) m = a; }
    return m;
}
double dsp_sumsq(const float *in, int n) {
    double s = 0.0;
    for (int i = 0; i < n; i++) s += (double)in[i] * in[i];
    return s;
}
/* acc += {Σ l·r, Σ l², Σ r²} ; r = acc0 / sqrt(acc1·acc2) (décroissance côté Python). */
void dsp_corr_accum(const float *l, const float *r, int n, double *acc) {
    double lr = 0, ll = 0, rr = 0;
    for (int i = 0; i < n; i++) { double a = l[i], b = r[i]; lr += a * b; ll += a * a; rr += b * b; }
    acc[0] += lr; acc[1] += ll; acc[2] += rr;
}

/* K-weighting BS.1770-4 à 48 kHz : étage 1 (shelf haut) puis étage 2 (passe-haut RLB).
 * Coefficients normalisés de la recommandation. st = {z1,z2 étage 1, z1,z2 étage 2}.
 * Retourne la SOMME des carrés du signal pondéré sur le bloc (gating/intégration en Python). */
double dsp_kweight_energy(const float *in, int n, double *st) {
    static const double s1[5] = {1.53512485958697, -2.69169618940638, 1.19839281085285,
                                 -1.69065929318241, 0.73248077421585};
    static const double s2[5] = {1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621};
    double a1z1 = st[0], a1z2 = st[1], a2z1 = st[2], a2z2 = st[3], e = 0.0;
    for (int i = 0; i < n; i++) {
        double x = in[i];
        double y = s1[0] * x + a1z1;
        a1z1 = s1[1] * x - s1[3] * y + a1z2;
        a1z2 = s1[2] * x - s1[4] * y;
        double w = s2[0] * y + a2z1;
        a2z1 = s2[1] * y - s2[3] * w + a2z2;
        a2z2 = s2[2] * y - s2[4] * w;
        e += w * w;
    }
    st[0] = flush_tiny(a1z1); st[1] = flush_tiny(a1z2);
    st[2] = flush_tiny(a2z1); st[3] = flush_tiny(a2z2);
    return e;
}

/* ---------------------------------------------------------------- générateurs */
/* Sinus : phase (radians) dans phase[0]. amp = crête. */
void dsp_sine(float *out, int n, float amp, float freq, double *phase) {
    const double w = 2.0 * M_PI * (double)freq / DSP_FS;
    double ph = phase[0];
    for (int i = 0; i < n; i++) { out[i] = amp * (float)sin(ph); ph += w; }
    ph = fmod(ph, 2.0 * M_PI);
    phase[0] = ph;
}

/* Bruit rose (Paul Kellett, version raffinée), blanc xorshift32 uniforme.
 * st = {b0..b6, graine (uint32 dans un double)} ; rms = niveau efficace demandé (linéaire).
 * La graine initiale doit être non nulle. */
/* gain qui ramène la sortie brute de Kellett à 1,0 efficace (mesuré, cf. tests) */
static const double dsp_pink_norm = 0.5647;
void dsp_pink(float *out, int n, float rms, double *st) {
    uint32_t s = (uint32_t)st[7];
    double b0 = st[0], b1 = st[1], b2 = st[2], b3 = st[3], b4 = st[4], b5 = st[5], b6 = st[6];
    const double k = (double)rms * dsp_pink_norm;
    for (int i = 0; i < n; i++) {
        s ^= s << 13; s ^= s >> 17; s ^= s << 5;
        double w = ((double)s / 2147483648.0) - 1.0;       /* [-1,1) */
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.96900 * b2 + w * 0.1538520;
        b3 = 0.86650 * b3 + w * 0.3104856;
        b4 = 0.55000 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.0168980;
        double p = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
        b6 = w * 0.115926;
        out[i] = (float)(p * k);
    }
    st[0] = b0; st[1] = b1; st[2] = b2; st[3] = b3; st[4] = b4; st[5] = b5; st[6] = b6;
    st[7] = (double)s;
}
