#!/bin/sh
# Build du noyau DSP de la console audio.  Usage : build_dsp.sh <chemin_sortie.so>
# -O3 -fPIC -shared : bibliothèque dynamique, chargée par ctypes (dsp.py).
# -mavx2 : même hypothèse de flotte que color_corrector (Xeon Scalable, AVX2 partout) ; PAS de
#          -march=native (le .so peut être construit sur un hôte et chargé sur un autre).
# Pas de -ffast-math : les récursions (biquad, enveloppes) doivent rester reproductibles et le
#          garde « limiteur <= plafond » s'appuie sur une arithmétique IEEE stricte.
# -fno-math-errno : libm sans errno (exp/log plus rapides, sans changer les résultats).
# Aucun .so n'est versionné : le livrer dans le conteneur est une décision séparée.
set -e
OUT="${1:?usage: build_dsp.sh <sortie.so>}"
cd "$(dirname "$0")"
# DSP_ARCH="" permet de builder sans AVX2 (banc sur une machine de dev qui n'en a pas).
cc -std=c11 -O3 ${DSP_ARCH--mavx2} -fPIC -fno-math-errno -Wall -Wextra -shared -o "$OUT" audio_dsp.c audio_plan.c -lm
echo "OK: $OUT"
