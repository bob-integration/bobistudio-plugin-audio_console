// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* audio_dsp.h — prototypes du noyau (audio_dsp.c), partagés avec l'exécuteur de plan (audio_plan.c). */
#ifndef AUDIO_DSP_H
#define AUDIO_DSP_H
#include <stdint.h>
void dsp_biquad(const float *in, float *out, int n, const double *c, double *z);
void dsp_biquad_chain(const float *in, float *out, int n, const double *c, double *z, int k);
void dsp_gain_ramp(const float *in, float *out, int n, float g0, float g1);
void dsp_mix_add(const float *in, float *out, int n, float g0, float g1);
void dsp_mix_add64(const float *in, double *out, int n, float g0, float g1);
void dsp_xfade(float *io, const float *dry, int n, float w0, float w1);
void dsp_mono_xfade(float *l, float *r, int n, float m0, float m1, float k);
void dsp_acc_add(const double *in, double *out, int n);
void dsp_sub_gain64(const double *sum, const double *contrib, float *out, int n, float g0, float g1);
void dsp_f64_to_f32(const double *in, float *out, int n);
void dsp_pan_mono_add64(const float *in, double *l, double *r, int n,
                        float pan0, float pan1, float g0, float g1);
void dsp_over(const float *in, int n, double *slot);
uint32_t dsp_ftz_enter(void);
void dsp_ftz_leave(uint32_t old);
void dsp_sub_gain(const float *sum, const float *contrib, float *out, int n, float g0, float g1);
void dsp_comp(const float *in, float *out, int n, const double *p, double *st);
void dsp_gate(const float *in, float *out, int n, const double *p, double *st);
void dsp_comp_det(const float *key, float *g, int n, const double *p, double *st);
void dsp_gate_det(const float *key, float *gout, int n, const double *p, double *st);
void dsp_duck_det(const float *key, float *gout, int n, const double *p, double *st);
void dsp_absmax2(const float *a, const float *b, float *out, int n);
void dsp_mulg(float *x, const float *g, int n);
void dsp_ms_decode(float *l, float *r, int n, float k);
void dsp_limiter(const float *in, float *out, int n, int L, const double *p, double *st);
void dsp_limtp(const float *in, float *out, int n, int L, const double *p, double *st);
void dsp_delay(const float *in, float *out, int n, float *ring, int size, int delay, int32_t *pos);
void dsp_pan_mono_add(const float *in, float *l, float *r, int n,
                      float pan0, float pan1, float g0, float g1);
void dsp_balance_add(const float *inl, const float *inr, float *l, float *r, int n,
                     float bal0, float bal1, float g0, float g1);
float dsp_peak(const float *in, int n);
double dsp_sumsq(const float *in, int n);
void dsp_corr_accum(const float *l, const float *r, int n, double *acc);
double dsp_kweight_energy(const float *in, int n, double *st);
void dsp_sine(float *out, int n, float amp, float freq, double *phase);
void dsp_pink(float *out, int n, float rms, double *st);
#endif
