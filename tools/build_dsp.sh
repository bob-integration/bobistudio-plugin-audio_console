#!/bin/sh
# Build du noyau DSP de la console audio.  Usage : build_dsp.sh <chemin_sortie.so>
# -O3 -fPIC -shared : bibliothèque dynamique, chargée par ctypes (dsp.py).
# -mavx2 : même hypothèse de flotte que color_corrector (Xeon Scalable, AVX2 partout) ; PAS de
#          -march=native (le .so peut être construit sur un hôte et chargé sur un autre).
# Pas de -ffast-math : les récursions (biquad, enveloppes) doivent rester reproductibles et le
#          garde « limiteur <= plafond » s'appuie sur une arithmétique IEEE stricte.
# -fno-math-errno : libm sans errno (exp/log plus rapides, sans changer les résultats).
# Aucun .so n'est versionné : le livrer dans le conteneur est une décision séparée.
#
# Deux familles d'unités (0.4.55, fil audio en C) :
#   - le calcul (audio_dsp.c, audio_plan.c) : drapeaux INCHANGÉS depuis la 0.4.54 (-std=c11 : contraction FMA
#     éteinte par la norme), donc sons inchangés au bit ;
#   - le fil audio et ses échanges (audio_rt.c, mxl_rt.c, talk_jitter.c, rt_rings.c) : -std=gnu11 (garde SIGBUS :
#     __thread, sigsetjmp) avec -ffp-contract=off EXPLICITE — en gnu11 GCC fusionnerait sinon a*b+c en FMA là où
#     le processeur l'a, et le fondu de l'ordre web / le produit clip × niveau n'arrondiraient plus comme numpy.
set -e
OUT="${1:?usage: build_dsp.sh <sortie.so>}"
cd "$(dirname "$0")"
# DSP_ARCH="" permet de builder sans AVX2 (banc sur une machine de dev qui n'en a pas).
ARCH=${DSP_ARCH--mavx2}
OBJ=$(mktemp -d)
trap 'rm -rf "$OBJ"' EXIT
for u in audio_dsp audio_plan; do
    cc -std=c11 -O3 $ARCH -fPIC -fno-math-errno -Wall -Wextra -c -o "$OBJ/$u.o" $u.c
done
for u in audio_rt mxl_rt talk_jitter rt_rings; do
    cc -std=gnu11 -O3 $ARCH -fPIC -fno-math-errno -ffp-contract=off -pthread -Wall -Wextra -c -o "$OBJ/$u.o" $u.c
done
cc -shared -pthread -o "$OUT" "$OBJ"/audio_dsp.o "$OBJ"/audio_plan.o "$OBJ"/audio_rt.o "$OBJ"/mxl_rt.o \
   "$OBJ"/talk_jitter.o "$OBJ"/rt_rings.o -lm
echo "OK: $OUT"
