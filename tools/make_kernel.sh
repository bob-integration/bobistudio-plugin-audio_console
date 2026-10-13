#!/bin/sh
# Construit le noyau livré avec le plugin : build/audio_dsp.so (+ build/kernel.json qui dit pour
# quelle ISA, vérifiée par le script AVANT de charger le .so — un .so -mavx2 chargé sur un CPU sans
# AVX2 charge très bien puis meurt en SIGILL au premier appel).
# Usage : sh tools/make_kernel.sh            (défaut : -mavx2, comme la flotte)
#         DSP_ARCH="" sh tools/make_kernel.sh  (scalaire, banc sans AVX2)
set -e
cd "$(dirname "$0")/.."
mkdir -p build
sh tools/build_dsp.sh "$PWD/build/audio_dsp.so"
if [ "${DSP_ARCH-x}" = "" ]; then ARCH=scalar; else ARCH=avx2; fi
ABI=$(sed -n 's/^#define DSP_ABI \([0-9]*\).*/\1/p' tools/audio_dsp.c)
printf '{"arch": "%s", "abi": %s}\n' "$ARCH" "$ABI" > build/kernel.json
echo "OK: build/audio_dsp.so ($ARCH)"
