#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Banc du MIXAGE AUTOMATIQUE (à lancer à la main, hors CI) : une conversation à plusieurs micros rendue hors ligne
par le moteur de la console (exécuteur C, le même noyau dsp_automix qu'en production), loi « gate » (d'origine, à
seuil) contre loi « share » (partage pur, 0.4.141), avec et sans protection d'ambiance. Aucun réseau, aucun conteneur.

MATÉRIEL DE TEST — SYNTHÉTIQUE, faute d'enregistrement multipiste disponible (dit tel quel dans les résultats) :
  · « parole » : synthèse additive (fondamentale 105-225 Hz selon l'orateur, glissando, harmoniques jusqu'à 4 kHz,
    enveloppe spectrale à deux formants tirés d'une table de voyelles) + fricatives (bruit filtré 3-8 kHz) en tête de
    certaines syllabes ; syllabes 80-260 ms à attaque raide (5-12 ms), mots de 1 à 4 syllabes, phrases de 3 à 9 mots,
    tours de parole avec ~15 % de chevauchements ; niveau ≈ −24 dBFS RMS pendant la parole ;
  · REPISSE : chaque orateur arrive dans les autres micros à −14 dB (voisins) à −20 dB (loin), retardé de 2 à 7 ms ;
  · BRUIT : souffle propre de chaque micro (rose, −68 dBFS) + fond de salle DIFFUS (rose, −65 dBFS, indépendant d'un
    micro à l'autre : au-dessus de ~150 Hz, deux micros à 1 m ne captent pas le même champ diffus) + grondement
    COMMUN cohérent sous 150 Hz (−72 dBFS, retardé de 1 à 8 ms selon le micro : il s'additionne en amplitude) ;
  · MUSIQUE de fond (scénario 3) : accords tenus + pulsation, −42 dBFS dans chaque micro.
  8 micros sur la table, 4 orateurs (les 4 autres micros ne captent que repisse et bruit).

MESURES (gains enregistrés à chaque bloc, rampe linéaire intra-bloc reconstruite comme l'OP_GAIN) :
  1. plancher de bruit de sortie quand 1, 2, 4, 8 micros sont ouverts (bruit seul) ;
  2. coupure d'attaque : gain moyen (puissance) sur les 20 premières ms de chaque mot qui ouvre une prise de parole,
     en absolu et par rapport au gain établi (100-300 ms plus loin) ;
  3. douceur : pente maximale du gain (dB/ms), modulation du gain de l'orateur seul en cours de phrase (écart-type) ;
  4. pompage du bruit : bruit seul reconstruit à travers les gains de la conversation, fenêtres de 50 ms ;
  5. fond musical : gain total et gain du micro le plus ouvert pendant la musique seule ; gain de l'orateur sur la
     musique.

    ./venv/bin/python plugins/audio_console/tools/automix_bench.py [--seconds 60] [--seed 1]
"""
import argparse
import math
import os
import subprocess
import sys
import tempfile

import numpy as np

P = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(P, "src"))
import console_model as cm  # noqa: E402
import dsp  # noqa: E402
import engine  # noqa: E402

FS, B = 48000, 240
NMIC, NTALK = 8, 4
VOWELS = [(730, 1090), (270, 2290), (300, 870), (530, 1840), (640, 1190), (440, 1020), (490, 1350), (660, 1720)]


def db(x):
    return 10.0 * math.log10(max(x, 1e-30))


def pink(n, rng, rms_db):
    """Bruit rose (1/f en puissance) de RMS donné."""
    w = rng.standard_normal(n + 1)
    f = np.fft.rfft(w)
    k = np.arange(len(f), dtype=float)
    k[0] = 1.0
    x = np.fft.irfft(f / np.sqrt(k), n + 1)[:n]
    x -= x.mean()
    return x * (10 ** (rms_db / 20.0) / np.sqrt(np.mean(x * x)))


def bandnoise(n, rng, lo, hi):
    f = np.fft.rfft(rng.standard_normal(n))
    fr = np.fft.rfftfreq(n, 1.0 / FS)
    f[(fr < lo) | (fr > hi)] = 0.0
    x = np.fft.irfft(f, n)
    return x / (np.sqrt(np.mean(x * x)) + 1e-12)


def syllable(rng, f0, dur):
    n = int(dur * FS)
    t = np.arange(n) / FS
    f1, f2 = VOWELS[rng.integers(len(VOWELS))]
    fi = f0 * (1.0 + rng.uniform(-0.12, 0.12) * t / max(dur, 1e-3))      # glissando
    ph = 2 * np.pi * np.cumsum(fi) / FS
    x = np.zeros(n)
    for k in range(1, int(4000 / f0) + 1):
        fk = k * f0
        a = (1.0 / k) * (1.0 + 6.0 / (1.0 + ((fk - f1) / 90.0) ** 2) + 4.0 / (1.0 + ((fk - f2) / 120.0) ** 2))
        x += a * np.sin(k * ph)
    att = int(rng.uniform(0.005, 0.012) * FS)
    env = np.ones(n)
    env[:att] = np.sin(0.5 * np.pi * np.arange(att) / att) ** 2
    rel = min(n - att, int(0.04 * FS))
    env[n - rel:] *= np.cos(0.5 * np.pi * np.arange(rel) / rel) ** 2
    env *= 1.0 - 0.35 * t / max(dur, 1e-3)
    x *= env
    if rng.random() < 0.3:                                                  # fricative en tête
        m = min(n, int(0.05 * FS))
        x[:m] += 0.6 * np.max(np.abs(x)) * bandnoise(m, rng, 3000, 8000) * np.hanning(2 * m)[:m] * 0.3
    return x


def talker_track(rng, f0, turns, n):
    """Signal d'un orateur + instants (échantillons) des débuts de prise de parole et des débuts de mots."""
    x = np.zeros(n)
    turn_on, words = [], []
    for (a, b) in turns:
        pos = int(a * FS)
        end = int(b * FS)
        turn_on.append(pos)
        while pos < end:
            nw = rng.integers(3, 10)
            for _ in range(nw):
                if pos >= end:
                    break
                words.append(pos)
                for _ in range(rng.integers(1, 5)):
                    d = rng.uniform(0.08, 0.26)
                    s = syllable(rng, f0, d)
                    m = min(len(s), n - pos)
                    if m <= 0:
                        break
                    x[pos:pos + m] += s[:m]
                    pos += m + int(rng.uniform(0.0, 0.03) * FS)
                pos += int(rng.uniform(0.08, 0.2) * FS)
            pos += int(rng.uniform(0.25, 0.6) * FS)                        # respiration entre phrases
    on = x != 0.0
    if on.any():
        x *= 10 ** (-24.0 / 20.0) / np.sqrt(np.mean(x[on] ** 2))
    return x, turn_on, words


def conversation(rng, seconds):
    """Tours de parole des NTALK orateurs, ~15 % de chevauchements."""
    turns = [[] for _ in range(NTALK)]
    t, last = 1.0, -1
    while t < seconds - 2.0:
        who = rng.choice([i for i in range(NTALK) if i != last])
        dur = rng.uniform(1.5, 5.0)
        turns[who].append((t, min(t + dur, seconds - 0.5)))
        last = who
        t += dur + (-rng.uniform(0.2, 0.8) if rng.random() < 0.15 else rng.uniform(0.15, 0.7))
    return turns


def delay(x, d):
    return np.concatenate([np.zeros(d), x[:len(x) - d]]) if d > 0 else x


def lowpass(x, fc):
    f = np.fft.rfft(x)
    f[np.fft.rfftfreq(len(x), 1.0 / FS) > fc] = 0.0
    return np.fft.irfft(f, len(x))


P_UNC = 10 ** (-6.8) + 10 ** (-6.5)            # puissance des bruits indépendants d'un micro (−68 et −65 dBFS)
P_COH = 10 ** (-7.2)                            # grondement commun cohérent (−72 dBFS)


def noises(rng, n):
    """Bruit propre + diffus (indépendants par micro), grondement commun cohérent < 150 Hz : liste par micro."""
    rum = lowpass(pink(n, rng, -60.0), 150.0)
    rum *= 10 ** (-72.0 / 20.0) / np.sqrt(np.mean(rum * rum))
    return [pink(n, rng, -68.0) + pink(n, rng, -65.0) + delay(rum, 48 * (j + 1)) for j in range(NMIC)]


def mics_from(rng, talk, noise, music=None):
    """Matrice de captation : direct 0 dB, repisse −14..−20 dB retardée, bruits, musique."""
    out = []
    for j in range(NMIC):
        y = noise[j].copy()
        for i in range(NTALK):
            if i == j:
                y = y + talk[i]
            else:
                dist = abs(i - j)
                g = 10 ** (-(14.0 + 2.0 * min(dist, 3)) / 20.0)
                y = y + g * delay(talk[i], 96 + 48 * dist)
        if music is not None:
            y = y + delay(music, 24 * j)
        out.append(y.astype(np.float32))
    return out


def music_bed(n, rng):
    t = np.arange(n) / FS
    x = np.zeros(n)
    chords = [(220.0, 277.2, 329.6), (196.0, 246.9, 293.7), (174.6, 220.0, 261.6), (196.0, 246.9, 311.1)]
    for c in range(int(n / FS / 2.0) + 1):
        a, b = int(c * 2.0 * FS), min(n, int((c + 1) * 2.0 * FS))
        for f in chords[c % len(chords)]:
            for k in (1, 2, 3):
                x[a:b] += np.sin(2 * np.pi * f * k * t[a:b]) / k
    beat = (np.sin(2 * np.pi * 2.0 * t) > 0.95) * bandnoise(n, rng, 60, 200) * 2.0
    x += beat
    return x * (10 ** (-42.0 / 20.0) / np.sqrt(np.mean(x * x)))


# ---------------------------------------------------------------- console
def doc(group):
    strips = []
    for i in range(NMIC):
        strips.append({"id": "s_%d" % i, "width": 1, "input": {"kind": "flow", "flow": "f_%d" % i, "channels": [0]},
                       "chain": [{"id": "e_m%d" % i, "kind": "mute", "params": {"on": False}},
                                 {"id": "e_f%d" % i, "kind": "fader", "params": {"gain_db": 0.0}}],
                       "sends": [{"id": "x_%d" % i, "bus": "b_pgm", "after": "e_f%d" % i, "level_db": 0.0}],
                       "automix": "a_1"})
    g = {"id": "a_1", "label": "Plateau"}
    g.update(group)
    return {"version": 1, "block_samples": B, "strips": strips, "zones": [], "automix_groups": [g],
            "buses": [{"id": "b_pgm", "kind": "master", "width": 1, "chain": [], "output": True}]}


MODES = {
    "off (pas d'automix)": {"mode": "share", "on": False},
    "gate (d'origine)": {"mode": "gate"},
    "share (partage pur)": {"mode": "share"},
    "share sans maintien": {"mode": "share", "hold": False},
    "share + ambiance 6 dB": {"mode": "share", "ambient": True, "ambient_db": 6.0},
}


def run(D, LIB, group, mics, closed=()):
    """Rend les micros ; retourne (sortie, gains par bloc (nblocs, NMIC))."""
    p = engine.compile_plan(doc(group), LIB, D, executor="c")
    for i in closed:
        p.set("strips.s_%d.chain.e_m%d.params.on" % (i, i), True)
    n = len(mics[0]) // B
    out = np.zeros(n * B, np.float32)
    G = np.zeros((n, NMIC))
    sids = ["s_%d" % i for i in range(NMIC)]
    for k in range(n):
        inp = {"f_%d" % i: mics[i][None, k * B:(k + 1) * B] for i in range(NMIC)}
        out[k * B:(k + 1) * B] = p.process(inp)["b_pgm"][0]
        ga = p.automix_gains()
        G[k] = [ga[s] for s in sids]
    return out, G


def per_sample(G):
    """Gains par échantillon : rampe linéaire de la fin du bloc précédent à la fin du bloc (comme l'OP_GAIN)."""
    prev = np.vstack([G[:1], G[:-1]])
    r = (np.arange(1, B + 1) / B)[None, :, None]
    return (prev[:, None, :] + (G - prev)[:, None, :] * r).reshape(-1, G.shape[1])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seconds", type=float, default=60.0)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--attack", type=float, help="essai : constante d'attaque du partage pur (ms)")
    ap.add_argument("--release", type=float, help="essai : constante de relâche du partage pur (ms)")
    a = ap.parse_args()
    if a.attack:
        engine.AM_SHARE_ATTACK_MS = a.attack
    if a.release:
        engine.AM_SHARE_RELEASE_MS = a.release
    print("partage pur : attaque %.1f ms, relâche %.0f ms" % (engine.AM_SHARE_ATTACK_MS, engine.AM_SHARE_RELEASE_MS))
    tmp = tempfile.mkdtemp(prefix="automix_bench_")
    so = os.path.join(tmp, "audio_dsp.so")
    env = dict(os.environ)
    if " avx2" not in open("/proc/cpuinfo").read():
        env["DSP_ARCH"] = ""
    subprocess.run(["sh", os.path.join(P, "tools", "build_dsp.sh"), so], env=env, check=True, capture_output=True)
    D = dsp.load(so)
    LIB = cm.load_library(os.path.join(P, "modules.json"))
    rng = np.random.default_rng(a.seed)
    n = int(a.seconds * FS) // B * B
    print("Matériel SYNTHÉTIQUE (voir l'en-tête) : %d micros, %d orateurs, %.0f s, graine %d\n" % (NMIC, NTALK, a.seconds, a.seed))

    # ---- 1. plancher de bruit selon le nombre de micros ouverts
    nm = mics_from(rng, [np.zeros(4 * FS)] * NTALK, noises(rng, 4 * FS))
    print("1. PLANCHER DE BRUIT de sortie (dBFS RMS, bruit seul, 1 s d'installation puis 3 s mesurées)")
    print("   %-24s" % "micros ouverts" + "".join("%9d" % k for k in (1, 2, 4, 8)) + "   écart 1→8")
    for name, grp in MODES.items():
        row = []
        for k in (1, 2, 4, 8):
            o, _ = run(D, LIB, grp, nm, closed=range(k, NMIC))
            row.append(db(np.mean(o[FS:].astype(float) ** 2)))
        print("   %-24s" % name + "".join("%9.2f" % v for v in row) + "   %+6.2f dB" % (row[-1] - row[0]))

    # ---- 2-4. conversation
    turns = conversation(rng, a.seconds)
    f0s = [110.0, 135.0, 195.0, 225.0]
    talk, ons, words = [], [], []
    for i in range(NTALK):
        x, t_on, w = talker_track(rng, f0s[i], turns[i], n)
        talk.append(x)
        ons.append(t_on)
        words.append(w)
    noise_only = noises(rng, n)
    mics = mics_from(rng, talk, noise_only)
    sole = np.zeros((NTALK, n), bool)
    act = np.array([np.convolve(np.abs(t) > 1e-4, np.ones(4800), "same") > 0 for t in talk])  # parle (±50 ms)
    for i in range(NTALK):
        sole[i] = act[i] & (act.sum(axis=0) == 1)
    nturn = sum(len(o) for o in ons)
    print("\n2-4. CONVERSATION : %d prises de parole, %d mots ; repisse −14..−20 dB, bruits comme en 1" %
          (nturn, sum(len(w) for w in words)))
    print("   %-24s %10s %10s %10s %10s %10s %10s %10s %10s" %
          ("", "att.abs", "att.rel", "att.pire", "fondu min", "mod.orat", "bruit moy", "pompage σ", "pompage pp"))
    print("   %-24s %10s %10s %10s %10s %10s %10s %10s %10s" % ("", "dB méd.", "dB méd.", "dB (5 %)", "ms (6 dB)", "dB σ", "dB/1 mic", "dB", "dB"))
    w = n // 2400
    for name, grp in MODES.items():
        _, G = run(D, LIB, grp, mics)
        g = per_sample(G)[:n]
        gdb = 20 * np.log10(np.maximum(g, 1e-6))
        L20, L100 = int(0.02 * FS), int(0.1 * FS)
        absl, rel = [], []
        for i in range(NTALK):
            for s in ons[i]:
                seg = talk[i][s:s + L20]
                if s + int(0.3 * FS) >= n or np.sum(seg ** 2) < 1e-12:
                    continue
                e_on = np.sum((g[s:s + L20, i] * seg) ** 2) / np.sum(seg ** 2)
                st = np.mean(g[s + L100:s + int(0.3 * FS), i] ** 2)
                absl.append(db(e_on))
                rel.append(db(e_on) - db(st))
        # fondu le plus court : temps minimal pour une variation de 6 dB d'un gain (pas de 1 ms)
        gm = gdb[::48]
        fade = None
        for lag in range(1, 40):
            if np.max(np.abs(gm[lag:] - gm[:-lag])) >= 6.0:
                fade = lag
                break
        mods = [np.std(gdb[sole[i] & (np.abs(talk[i]) > 1e-4), i]) for i in range(NTALK) if sole[i].any()]
        # bruit IMPLIQUÉ par les gains, par fenêtre : Σg²·P(indépendants) + (Σg)²·P(cohérent), rapporté à un micro
        # à 0 dB — sans la variance propre d'une réalisation de bruit rose sur 50 ms (qui masquerait le pompage)
        gw = g[:w * 2400].reshape(w, 2400, NMIC)
        e = np.sum(np.mean(gw ** 2, axis=1), axis=1) * P_UNC + np.mean(np.sum(gw, axis=2) ** 2, axis=1) * P_COH
        lv = 10 * np.log10(e / (P_UNC + P_COH))
        print("   %-24s %10.2f %10.2f %10.2f %10s %10.2f %10.2f %10.2f %10.2f" %
              (name, np.median(absl), np.median(rel), np.percentile(absl, 5), "%d" % fade if fade else "> 40",
               np.mean(mods) if mods else 0.0, np.mean(lv), np.std(lv), np.percentile(lv, 99) - np.percentile(lv, 1)))
    print("   att.abs : gain moyen (puissance) sur les 20 premières ms d'une prise de parole (0 dB = rien de perdu) ;")
    print("   att.rel : le même, rapporté au gain établi 100-300 ms plus loin ; att.pire : 5e centile de att.abs ;")
    print("   fondu min : plus courte durée d'une variation de 6 dB d'un gain (rampe linéaire par bloc de 5 ms : pas de clic) ;")
    print("   mod.orat : écart-type du gain de l'orateur quand il parle seul ;")
    print("   bruit : puissance de bruit que les gains de la conversation laissent passer, par fenêtre de 50 ms, rapportée à")
    print("   UN micro ouvert à 0 dB : moyenne, écart-type, étendue 1-99 % (le pompage que l'on entendrait).")

    # ---- 5. fond musical
    m = 20 * FS // B * B
    mus = music_bed(m, rng)
    t2 = np.zeros(m)
    x, _, _ = talker_track(rng, 135.0, [(12.0, 19.5)], m)
    t2 += x
    mm = mics_from(rng, [t2 if i == 1 else np.zeros(m) for i in range(NTALK)], noises(rng, m), mus)
    print("\n5. FOND MUSICAL (−42 dBFS dans chaque micro) : musique seule 0-12 s, orateur 2 sur la musique 12-19,5 s")
    print("   %-24s %14s %14s %14s %14s" % ("", "Σg² musique", "micro + ouvert", "orateur/musiq", "Σg² orateur"))
    for name, grp in MODES.items():
        _, G = run(D, LIB, grp, mm)
        a0, a1 = int(6 * FS / B), int(12 * FS / B)
        b0, b1 = int(13 * FS / B), int(19 * FS / B)
        tot_m = db(np.mean(np.sum(G[a0:a1] ** 2, axis=1)))
        top_m = db(np.mean(np.max(G[a0:a1] ** 2, axis=1)))
        tlk = db(np.mean(G[b0:b1, 1] ** 2))
        tot_t = db(np.mean(np.sum(G[b0:b1] ** 2, axis=1)))
        print("   %-24s %11.2f dB %11.2f dB %11.2f dB %11.2f dB" % (name, tot_m, top_m, tlk, tot_t))

    # ---- 6. voix faible (orateur lointain) après une voix normale
    m = 14 * FS // B * B
    xa, _, _ = talker_track(rng, 110.0, [(0.5, 5.0)], m)
    xb, onb, _ = talker_track(rng, 195.0, [(6.5, 13.0)], m)
    xb *= 10 ** ((-56.0 + 24.0) / 20.0)                     # −56 dBFS RMS : 7 dB au-dessus du bruit d'un micro
    mm = mics_from(rng, [xa, np.zeros(m), xb, np.zeros(m)], noises(rng, m))
    print("\n6. VOIX FAIBLE : orateur 0 à −24 dBFS (0,5-5 s), puis orateur 2 seul à −56 dBFS (6,5-13 s), bruit ≈ −63 dBFS")
    print("   %-24s %16s %16s" % ("", "gain orateur 2", "1re seconde"))
    for name, grp in MODES.items():
        _, G = run(D, LIB, grp, mm)
        a0, a1 = int(7.5 * FS / B), int(13 * FS / B)
        b0, b1 = int(6.5 * FS / B), int(7.5 * FS / B)
        print("   %-24s %13.2f dB %13.2f dB" % (name, db(np.mean(G[a0:a1, 2] ** 2)), db(np.mean(G[b0:b1, 2] ** 2))))


if __name__ == "__main__":
    main()
