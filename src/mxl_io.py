# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""E/S MXL de la console audio : lecteurs par flux, écrivains contigus, libération par tranches de 1 ms.

Module SANS import de bobimxl : le binding (ou un faux, dans les tests) est passé au constructeur,
ainsi que l'horloge TAI. Toute la politique « jamais bloquer, jamais muet » est ici :

- LECTURE : `read(flux, début, n)` rend un bloc (canaux, n) float32 ou None, et ne lève JAMAIS.
  Flux inexistant, en retard, figé : None + compteurs, la console met du silence pour la tranche.
  Un producteur recréé sous le même nom laisse un lecteur sur l'anneau MORT (index figé, aucune
  exception) : `poll_stale()` est appelé quand la lecture ne rend rien — la garde implicite de
  bobimxl est inatteignable dans cet état (cf. sonde_latence). Si le flux reste muet trop
  longtemps, le lecteur est jeté et recréé.
- ÉCRITURE : index EXPLICITE et strictement contigu par sortie (`AudioWriter.write(index=)`), jamais
  l'index recalculé par le writer. Un décalage de latence (changement de structure, rattrapage)
  est absorbé ici : trou comblé de silence, recouvrement écarté, saut franc au-delà de MAX_FILL.
- LIBÉRATION : l'audio MXL s'écrit par tranches du grain du cœur (1 ms = 48 échantillons aujourd'hui ; les consommateurs lisent par grain
  et comblent de silence ce qu'ils ne trouvent pas : un bloc de 5 ms d'un coup ferait du silence
  injecté 4 fois sur 5). `Pacer` retient chaque tranche jusqu'à l'instant de sa FIN.
"""
import collections
import math
import threading
import time

import numpy as np

FS = 48000
MAX_FILL = 9600                 # trou comblé de silence jusqu'à 200 ms, saut franc au-delà
FILL_STEP = 480
RECREATE_AFTER_S = 10.0         # flux muet depuis plus longtemps : lecteur jeté et recréé
POLL_STALE_S = 1.0
SILENT_AFTER_S = 2.0            # None depuis plus longtemps : « silent » plutôt que « late »
RETRY_BACKOFF = (0.5, 1.0, 2.0, 5.0)
ARRIVAL_WINDOW_S = 10.0         # avance des sources : la PIRE sur 10 s (l'audio d'une capture arrive en dent de scie)
UNDEFINED_INDEX = 2 ** 64 - 1


class Arrival:
    """AVANCE d'une source sur le point de lecture (2026-10-28) : head − (start + n) en échantillons, notée à chaque
    lecture ; < 0 = les échantillons demandés n'étaient pas encore écrits. On garde la plus petite par seconde sur
    ARRIVAL_WINDOW_S : c'est le PIRE moment qui fait la lecture à sec, pas une valeur isolée."""
    __slots__ = ("buckets", "last")

    def __init__(self):
        self.buckets = collections.deque()          # [seconde, plus petite avance]
        self.last = None

    def note(self, v, now):
        v = int(v)
        self.last = v
        sec = int(now)
        if self.buckets and self.buckets[-1][0] == sec:
            if v < self.buckets[-1][1]:
                self.buckets[-1][1] = v
        else:
            self.buckets.append([sec, v])
        while self.buckets and self.buckets[0][0] <= sec - ARRIVAL_WINDOW_S:
            self.buckets.popleft()

    def worst(self, now):
        lo = int(now) - ARRIVAL_WINDOW_S
        vals = [v for sec, v in self.buckets if sec > lo]
        return min(vals) if vals else None


DEFAULT_GRAIN = 48          # 1 ms at 48 kHz: an Io that carries no grain (a test double, an older caller)


def io_grain(io):
    """The bus grain an Io carries, or DEFAULT_GRAIN when it carries none."""
    return int(getattr(io, "grain", None) or DEFAULT_GRAIN)


def chunk_size(block_samples, grain):
    """Write size: `grain` samples (core setting mxl_audio_grain_us, 48 = 1 ms) if the block fits it,
    else the greatest common divisor of the grain and the block (>= 16), else the whole block
    (accepted exception)."""
    g = math.gcd(int(block_samples), int(grain))
    return g if g >= 16 else int(block_samples)


def write_size(io, block_samples):
    """chunk_size for this Io's grain, remembered as the grain its writers ANNOUNCE (flowDef tag): a
    reader sizes its delay on what we really write, not on the core setting (16 at block 16, not 48)."""
    c = chunk_size(block_samples, io_grain(io))
    io.write_grain = c
    return c


class FlowIn:
    __slots__ = ("name", "reader", "state", "next_try", "attempt", "none_since", "last_ok",
                 "next_poll", "reads", "misses", "reopens", "recreated", "errors", "last_error",
                 "channels", "arrival")

    def __init__(self, name):
        self.name = name
        self.reader = None
        self.state = "absent"
        self.next_try = 0.0
        self.attempt = 0
        self.none_since = None
        self.last_ok = None
        self.next_poll = 0.0
        self.reads = self.misses = self.reopens = self.recreated = self.errors = 0
        self.last_error = None
        self.channels = None
        self.arrival = Arrival()

    def info(self, now=None):
        return {"state": self.state, "reads": self.reads, "misses": self.misses,
                "reopens": self.reopens, "recreated": self.recreated, "errors": self.errors,
                "channels": self.channels, "last_error": self.last_error,
                "slack": self.arrival.worst(time.monotonic() if now is None else now), "slack_last": self.arrival.last}


class OutPort:
    """Une sortie MXL : un flux, un index contigu."""

    def __init__(self, io, oid, name, channels):
        self.io, self.oid, self.name, self.channels = io, oid, name, int(channels)
        self.writer = None
        self.grain = None                           # write size the open writer announces
        self.next_idx = None
        self.next_try = 0.0
        self.attempt = 0
        self.written = self.filled = self.dropped = self.jumps = self.errors = 0
        self.last_error = None

    def _open(self):
        now = self.io.clock()
        if now < self.next_try:
            return False
        try:
            g = getattr(self.io, "write_grain", None)
            self.writer = self.io.mxl.AudioWriter(self.io.instance(), self.name,
                                                  channels=self.channels, sample_rate=FS,
                                                  index_mode="tai", grain=g)
            self.grain = g
            self.attempt = 0
            return True
        except Exception as e:
            self.errors += 1
            self.last_error = "%s: %s" % (type(e).__name__, e)
            self.next_try = now + RETRY_BACKOFF[min(self.attempt, len(RETRY_BACKOFF) - 1)]
            self.attempt += 1
            return False

    def close(self):
        w, self.writer = self.writer, None
        if w is not None:
            try:
                w.close()
            except Exception:
                pass
        self.next_idx = None

    def _write(self, data):
        """data (canaux, n) float32 à l'index courant. Une erreur ferme le writer (réouverture
        au prochain tour) et perd CE bloc — comptée, jamais silencieuse."""
        if self.writer is None and not self._open():
            self.dropped += data.shape[1]
            self.next_idx = None
            return
        n = data.shape[1]
        try:
            self.writer.write(np.ascontiguousarray(data.T, dtype=np.float32), index=self.next_idx)
        except Exception as e:
            self.errors += 1
            self.last_error = "%s: %s" % (type(e).__name__, e)
            self.dropped += n
            self.close()
            return
        self.next_idx += n
        self.written += n

    def put(self, start, data):
        """Écrit `data` (canaux, n) dont le premier échantillon porte l'index `start`."""
        if data.shape[0] != self.channels:
            self.dropped += data.shape[1]
            self.last_error = "width_mismatch: got %d, want %d" % (data.shape[0], self.channels)
            return
        if self.writer is not None and self.grain != getattr(self.io, "write_grain", None):
            w, self.writer = self.writer, None      # block size changed: reopen to announce the new write
            try:                                    # size; the index stays contiguous (next_idx kept)
                w.close()
            except Exception:
                pass
        if self.next_idx is None:
            self.next_idx = int(start)
        gap = int(start) - self.next_idx
        if gap > 0:
            if gap <= MAX_FILL:
                z = np.zeros((self.channels, FILL_STEP), np.float32)
                left = gap
                while left > 0:
                    k = min(left, FILL_STEP)
                    self._write(z[:, :k])
                    if self.next_idx is None:
                        return
                    left -= k
                self.filled += gap
            else:
                self.jumps += 1
                self.next_idx = int(start)
        elif gap < 0:
            drop = min(-gap, data.shape[1])
            self.dropped += drop
            data = data[:, drop:]
            if data.shape[1] == 0:
                return
        self._write(data)

    def info(self):
        return {"flow": self.name, "channels": self.channels, "written": self.written,
                "next_index": self.next_idx, "filled": self.filled, "dropped": self.dropped,
                "jumps": self.jumps, "errors": self.errors, "last_error": self.last_error}


class Io:
    def __init__(self, mxl, domain, log=print, grain=48):
        self.mxl, self.domain, self.log = mxl, domain, log
        self.grain = int(grain)                     # bus audio grain in samples (bobimxl.audio_grain)
        self.write_grain = None                     # what writers announce: write_size() of the current block
        self._inst = None
        self.flows = {}
        self.ports = {}
        self.bus_error = threading.Event()          # posé par le gestionnaire de SIGBUS
        self.sigbus = 0

    # -- temps (TAI) --
    def now_ns(self):
        return int(self.mxl.now_tai())

    def clock(self):
        """Secondes (horloge TAI) pour les temporisations : la même horloge que le reste, donc
        pilotable par un faux binding dans les tests."""
        return self.now_ns() / 1e9

    def now_index(self):
        return self.now_ns() * FS // 1_000_000_000

    @staticmethod
    def ns_of_index(i):
        return -(-int(i) * 1_000_000_000 // FS)             # plafond : jamais avant l'échantillon

    def sleep_until_ns(self, ns):
        self.mxl.sleep_until_tai(int(ns))

    def instance(self):
        if self._inst is None:
            self._inst = self.mxl.Instance(self.domain)
        return self._inst

    # -- SIGBUS : le bus a disparu sous nos pieds, tout est rouvert --
    def check_bus_error(self):
        if not self.bus_error.is_set():
            return False
        self.bus_error.clear()
        self.sigbus += 1
        for fi in self.flows.values():
            self._drop(fi, "SIGBUS")
        for p in self.ports.values():
            p.close()
        return True

    # -- lecture --
    def _drop(self, fi, why):
        r, fi.reader = fi.reader, None
        if r is not None:
            try:
                r.close()
            except Exception:
                pass
        fi.state = "absent"
        fi.none_since = None
        fi.last_error = str(why)

    def head(self, flow):
        """Tête d'écriture du flux (index one-past-the-end), ou None (lecteur pas encore ouvert, tête inconnue). Pour
        le mode « au fil de l'eau » (runtime.Follow) : la lecture qui suit ouvre le lecteur au besoin."""
        fi = self.flows.get(flow)
        if fi is None or fi.reader is None:
            return None
        try:
            h = int(fi.reader.head_index())
        except Exception:
            return None
        return None if h == UNDEFINED_INDEX else h

    def read(self, flow, start, n):
        fi = self.flows.get(flow)
        if fi is None:
            fi = self.flows[flow] = FlowIn(flow)
        mono = self.clock()
        if fi.reader is None:
            if mono < fi.next_try:
                return None
            try:
                fi.reader = self.mxl.AudioReader(self.instance(), flow)
                fi.attempt = 0
                fi.state = "silent"
                fi.none_since = mono
            except Exception as e:
                fi.errors += 1
                fi.last_error = "%s: %s" % (type(e).__name__, e)
                fi.state = "absent"
                fi.next_try = mono + RETRY_BACKOFF[min(fi.attempt, len(RETRY_BACKOFF) - 1)]
                fi.attempt += 1
                return None
        try:
            head = int(fi.reader.head_index())       # avance de la source, AVANT la lecture (comme le fil C)
            if head != UNDEFINED_INDEX:
                fi.arrival.note(head - (int(start) + int(n)), mono)
        except Exception:
            pass
        try:
            a = fi.reader.read_from(int(start), int(n))
        except Exception as e:                      # SIGBUS levé, flux détruit : on repart de zéro
            fi.errors += 1
            self._drop(fi, "%s: %s" % (type(e).__name__, e))
            return None
        if a is None or getattr(a, "shape", (0,))[0] != n:
            fi.misses += 1
            if fi.none_since is None:
                fi.none_since = mono
            # La lecture n'arme la garde de génération que si elle a déjà servi quelque chose, et
            # un anneau mort a une tête FIGÉE : on l'exécute donc ici, sans lire.
            if mono >= fi.next_poll:
                fi.next_poll = mono + POLL_STALE_S
                try:
                    if fi.reader.poll_stale():
                        fi.reopens += 1
                except Exception as e:
                    fi.last_error = "poll_stale: %s" % e
            age = mono - fi.none_since
            fi.state = "silent" if age > SILENT_AFTER_S else "late"
            if age > RECREATE_AFTER_S:
                fi.recreated += 1
                self._drop(fi, "muet depuis %.0f s : lecteur recréé" % age)
            return None
        fi.reads += 1
        fi.none_since = None
        fi.last_ok = mono
        fi.state = "ok"
        a = np.ascontiguousarray(np.asarray(a, np.float32).T)
        fi.channels = int(a.shape[0])
        return a

    # -- sorties --
    def sync_outputs(self, wanted):
        """wanted : {oid: (nom de flux, largeur)}. Ferme les retirées et celles dont la largeur change."""
        for oid in list(self.ports):
            w = wanted.get(oid)
            if w is None or w[1] != self.ports[oid].channels or w[0] != self.ports[oid].name:
                self.ports.pop(oid).close()
        for oid, (name, ch) in wanted.items():
            if oid not in self.ports:
                self.ports[oid] = OutPort(self, oid, name, ch)

    def close(self):
        for p in self.ports.values():
            p.close()
        for fi in self.flows.values():
            self._drop(fi, "arrêt")


class Pacer:
    """Retient les blocs calculés et libère chaque tranche à l'instant de sa FIN (index d'échantillon
    + taille <= index TAI courant) : jamais d'échantillon écrit avant son heure."""

    def __init__(self, io):
        self.io = io
        self.q = collections.deque()               # [début, {oid: (largeur, n)}, pos, chunk, n]
        self.lock = threading.Lock()
        self.chunks = 0

    def push(self, start, outs, chunk):
        n = next(iter(outs.values())).shape[1] if outs else 0
        if n:
            with self.lock:
                self.q.append([int(start), outs, 0, int(chunk), n])

    def pending(self):
        with self.lock:
            return sum(e[4] - e[2] for e in self.q)

    def next_due_ns(self):
        with self.lock:
            if not self.q:
                return None
            s, _, pos, ch, n = self.q[0]
        return Io.ns_of_index(s + pos + min(ch, n - pos))

    def flush(self):
        """Écrit toutes les tranches échues. Retourne leur nombre."""
        done = 0
        now = self.io.now_index()
        while True:
            with self.lock:
                if not self.q:
                    return done
                e = self.q[0]
                s, outs, pos, ch, n = e
                k = min(ch, n - pos)
                if s + pos + k > now:
                    return done
                e[2] += k
                if e[2] >= n:
                    self.q.popleft()
            for oid, arr in outs.items():
                p = self.io.ports.get(oid)
                if p is not None:
                    p.put(s + pos, arr[:, pos:pos + k])
            done += 1
            self.chunks += 1


# ═══ flux audio HTTP : écoute (bus d'écoute -> navigateur) et ordre web (navigateur -> entrée de l'ordre) ═══
# Dans ce module pour être livré avec lui (aucun fichier de plus dans `files` du manifeste). PUR : le HTTP est
# dans control.py, les appels `push` / `pull` dans runtime.py.
# Contrat de /listen.pcm : int16 petit-boutiste entrelacé stéréo 48 kHz, un morceau par bloc de 10 ms (480
# trames) depuis le bord vif ; un client lent perd de l'audio (le plus ancien) et ne ralentit jamais le moteur.
CHUNK_FRAMES = 480                 # 10 ms
MAX_LISTENERS = 4
CLIENT_QUEUE = 100                 # morceaux gardés par client (1 s) ; au-delà on jette le plus ancien

TALK_TARGET_MS = 60.0
TALK_MAX_MS = 250.0
TALK_TIMEOUT_MS = 200.0
TALK_MIN_FRAMES, TALK_MAX_FRAMES = 240, 4800
TALK_TRIM_MARGIN_MS = 30.0         # dérive : tampon > cible + marge ...
TALK_TRIM_DWELL_MS = 100.0         # ... pendant ce temps de lecture => on retire TALK_TRIM_MS d'audio
TALK_TRIM_MS = 10.0
TALK_XFADE = 48                    # fondu enchaîné (1 ms) sur la jointure : pas de clic
TALK_RESYNC_SEQ = 1000             # saut de numéro de séquence au-delà duquel on resynchronise (client relancé)


def to_pcm16(x):
    """float32 (n,) ou (2, n) -> int16 (entrelacé si 2 rangées). Arrondi au plus proche, saturé."""
    y = np.rint(np.clip(np.asarray(x, np.float32) * 32768.0, -32768.0, 32767.0)).astype(np.int16)
    return y if y.ndim == 1 else np.ascontiguousarray(y.T).reshape(-1)


class ListenClient:
    def __init__(self, hub, mono):
        self.hub, self.mono = hub, mono
        self.q = collections.deque()
        self.cv = threading.Condition()
        self.dropped = 0
        self.closed = False

    def _put(self, data):
        with self.cv:
            if len(self.q) >= CLIENT_QUEUE:
                self.q.popleft()               # client lent : on perd le plus ancien, le bord vif reste proche
                self.dropped += 1
            self.q.append(data)
            self.cv.notify()

    def get(self, timeout=1.0):
        with self.cv:
            if not self.q and not self.closed:
                self.cv.wait(timeout)
            return self.q.popleft() if self.q else None

    def close(self):
        self.closed = True
        self.hub._remove(self)


class ListenHub:
    """Distribue les blocs du bus d'écoute à au plus MAX_LISTENERS clients, par morceaux de 480 trames."""

    def __init__(self, max_clients=MAX_LISTENERS):
        self.max_clients = max_clients
        self.lock = threading.Lock()
        self.clients = []
        self._carry = np.zeros((2, 0), np.float32)
        self.chunks = 0
        self.dropped = 0                # morceaux perdus par des clients lents (cumul, clients partis compris)

    def open(self, mono=False):
        """Nouveau client au bord vif, ou None s'il y a déjà max_clients écouteurs."""
        with self.lock:
            if len(self.clients) >= self.max_clients:
                return None
            c = ListenClient(self, mono)
            if not self.clients:
                self._carry = np.zeros((2, 0), np.float32)       # repart d'un bord de morceau
            self.clients.append(c)
            return c

    def _remove(self, c):
        with self.lock:
            if c in self.clients:
                self.clients.remove(c)
                self.dropped += c.dropped

    def count(self):
        return len(self.clients)

    def push(self, block):
        """block : float32 (largeur 1|2, B). Jamais bloquant (verrou bref, files bornées)."""
        if not self.clients:
            return
        b = np.asarray(block, np.float32)
        if b.shape[0] == 1:
            b = np.concatenate([b, b])
        with self.lock:
            clients = list(self.clients)
            self._carry = np.concatenate([self._carry, b], axis=1) if self._carry.shape[1] else b
            while self._carry.shape[1] >= CHUNK_FRAMES:
                ch, self._carry = self._carry[:, :CHUNK_FRAMES], self._carry[:, CHUNK_FRAMES:]
                stereo = to_pcm16(ch).tobytes()
                mono = None
                self.chunks += 1
                for c in clients:
                    if c.mono:
                        if mono is None:
                            mono = to_pcm16(0.5 * (ch[0] + ch[1])).tobytes()
                        c._put(mono)
                    else:
                        c._put(stereo)

    def stats(self):
        with self.lock:
            return {"clients": len(self.clients), "max": self.max_clients, "chunks": self.chunks,
                    "dropped": self.dropped + sum(c.dropped for c in self.clients)}


class TalkJitter:
    """Tampon de gigue de l'ordre web. Les paquets (numéro de séquence + int16 mono) sont remis en ordre ;
    la lecture démarre quand `target_ms` sont en tampon, et s'arrête (silence + compteur) quand il se vide,
    puis RE-ARME le préremplissage. Au-delà de `max_ms` on jette les paquets les plus anciens (overflow).
    CORRECTION DE DÉRIVE (horloge de l'émetteur plus rapide que la nôtre) : si le tampon reste au-dessus de
    cible + 30 ms pendant 100 ms de lecture, on retire 10 ms d'audio (fondu enchaîné de 1 ms sur la jointure)
    et on recommence tant que c'est nécessaire ; le tampon se range donc entre la cible et ~cible + 50 ms
    (le pas des paquets de 20 ms fait une dent de scie). Jamais d'étirement : sous la cible on ne fait rien
    (émetteur lent : le tampon se vide, sous-alimentation comptée, silence, préremplissage réarmé).
    Sans paquet depuis `timeout_ms` : source inactive, silence, tampon vidé (un redémarrage ne rejoue pas
    de l'audio périmé). `clock` injectable (tests)."""

    def __init__(self, target_ms=TALK_TARGET_MS, max_ms=TALK_MAX_MS, timeout_ms=TALK_TIMEOUT_MS,
                 clock=time.monotonic):
        self.target = int(target_ms * FS / 1000)
        self.max = int(max_ms * FS / 1000)
        self.timeout = timeout_ms / 1000.0
        self.clock = clock
        self.lock = threading.Lock()
        self.reset_counters()
        self._clear()

    def reset_counters(self):
        self.packets = self.underruns = self.overflows = 0
        self.lost = self.late = self.resyncs = self.rejected = self.trims = 0
        self.last_seq = None

    def _clear(self):
        self.pkts = {}                 # seq -> int16 (n,)
        self.cur = np.zeros(0, np.float32)     # échantillons du paquet en cours de lecture
        self.next_seq = None
        self.playing = False
        self.above = 0                  # échantillons lus tandis que le tampon dépassait cible + marge
        self.xf = None                  # restes de l'ancienne continuité, à fondre dans le prochain bloc
        self.started = False            # la lecture a déjà démarré une fois (avant : un numéro plus bas recule le départ)
        self.last_rx = None

    def _buffered(self):
        return self.cur.size + sum(p.size for p in self.pkts.values())

    # ------------------------------------------------------------------ côté réseau
    def put(self, seq, samples):
        """Un paquet. Retourne False s'il est rejeté (taille hors 240..4800 trames)."""
        x = np.asarray(samples, np.int16)
        if not (TALK_MIN_FRAMES <= x.size <= TALK_MAX_FRAMES):
            with self.lock:
                self.rejected += 1
            return False
        now = self.clock()
        with self.lock:
            if self.last_rx is not None and now - self.last_rx > self.timeout:
                self._clear()                              # source revenue après un silence : repart à neuf
            self.last_rx = now
            self.packets += 1
            self.last_seq = seq
            if self.next_seq is None:
                self.next_seq = seq
            elif abs(seq - self.next_seq) > TALK_RESYNC_SEQ:
                self.resyncs += 1                          # client relancé (numérotation repartie)
                self._clear()
                self.last_rx = now
                self.next_seq = seq
            if seq < self.next_seq and not self.started and seq not in self.pkts:
                self.next_seq = seq                        # désordre AVANT le départ de la lecture : on recule le départ
            if seq < self.next_seq or seq in self.pkts:
                self.late += 1                             # déjà passé ou en double
                return True
            self.pkts[seq] = x
            while self._buffered() > self.max:             # overflow : le plus ancien part
                old = min(self.pkts) if self.pkts else None
                if old is None:
                    self.cur = self.cur[self.cur.size - self.max:]
                else:
                    del self.pkts[old]
                    if old == self.next_seq:
                        self.next_seq = old + 1
                self.overflows += 1
            return True

    # ------------------------------------------------------------------ côté moteur
    def active(self):
        return self.last_rx is not None and self.clock() - self.last_rx <= self.timeout

    def _refill(self):
        """Amène le prochain paquet dans `cur` ; True si fait. Un trou (paquet manquant) est abandonné quand
        le tampon contient déjà de quoi lire au-delà : on compte `lost` et on saute."""
        if not self.pkts:
            return False
        if self.next_seq in self.pkts:
            p = self.pkts.pop(self.next_seq)
            self.next_seq += 1
        else:
            nxt = min(self.pkts)
            if self._buffered() < self.target:             # on attend encore le retardataire
                return False
            self.lost += nxt - self.next_seq
            p = self.pkts.pop(nxt)
            self.next_seq = nxt + 1
        self.cur = np.concatenate([self.cur, p.astype(np.float32) / 32768.0])
        return True

    def _take(self, k):
        """k échantillons du flux (silence si le tampon est à sec)."""
        o = np.zeros(k, np.float32)
        f = 0
        while f < k:
            if self.cur.size == 0 and not self._refill():
                break
            j = min(k - f, self.cur.size)
            o[f:f + j] = self.cur[:j]
            self.cur = self.cur[j:]
            f += j
        return o

    def _drift(self, n):
        """Tampon durablement trop plein : retire 10 ms (jamais d'étirement, cf. docstring de la classe)."""
        trim = int(TALK_TRIM_MS * FS / 1000)
        if self._buffered() <= self.target + int(TALK_TRIM_MARGIN_MS * FS / 1000) + trim + TALK_XFADE:
            self.above = 0
            return
        self.above += n
        if self.above < int(TALK_TRIM_DWELL_MS * FS / 1000):
            return
        self.above = 0
        self.xf = self._take(TALK_XFADE)                   # ce qui aurait suivi ...
        self._take(trim)                                   # ... puis 10 ms jetées
        self.trims += 1

    def pull(self, n):
        """n échantillons float32 (silence quand il n'y a rien à jouer)."""
        out = np.zeros(n, np.float32)
        with self.lock:
            if self.last_rx is None:
                return out
            if self.clock() - self.last_rx > self.timeout:
                self._clear()                              # inactive : silence, tampon rendu
                return out
            if not self.playing:
                if self._buffered() < self.target:
                    return out
                self.playing = self.started = True
            filled = 0
            while filled < n:
                if self.cur.size == 0 and not self._refill():
                    break
                k = min(n - filled, self.cur.size)
                out[filled:filled + k] = self.cur[:k]
                self.cur = self.cur[k:]
                filled += k
            if self.xf is not None:
                m = min(len(self.xf), n)
                w = (np.arange(1, m + 1, dtype=np.float32) / (len(self.xf) + 1))
                out[:m] = self.xf[:m] * (1.0 - w) + out[:m] * w
                self.xf = None
            if filled == n:
                self._drift(n)
            if filled < n:                                 # vide en plein jeu : sous-alimentation
                self.underruns += 1
                self.playing = False
        return out

    def stats(self):
        with self.lock:
            return {"active": self.active(), "buffer_ms": round(self._buffered() * 1000.0 / FS, 2),
                    "playing": self.playing, "packets": self.packets, "underruns": self.underruns,
                    "overflows": self.overflows, "trims": self.trims, "lost": self.lost, "late": self.late,
                    "resyncs": self.resyncs, "rejected": self.rejected, "last_seq": self.last_seq,
                    "target_ms": self.target * 1000.0 / FS, "max_ms": self.max * 1000.0 / FS}
