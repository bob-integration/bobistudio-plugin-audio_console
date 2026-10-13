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
- LIBÉRATION : l'audio MXL s'écrit par tranches de 1 ms (les consommateurs lisent par 48 échantillons
  et comblent de silence ce qu'ils ne trouvent pas : un bloc de 5 ms d'un coup ferait du silence
  injecté 4 fois sur 5). `Pacer` retient chaque tranche jusqu'à l'instant de sa FIN.
"""
import collections
import math
import threading

import numpy as np

FS = 48000
MAX_FILL = 9600                 # trou comblé de silence jusqu'à 200 ms, saut franc au-delà
FILL_STEP = 480
RECREATE_AFTER_S = 10.0         # flux muet depuis plus longtemps : lecteur jeté et recréé
POLL_STALE_S = 1.0
SILENT_AFTER_S = 2.0            # None depuis plus longtemps : « silent » plutôt que « late »
RETRY_BACKOFF = (0.5, 1.0, 2.0, 5.0)


def chunk_size(block_samples):
    """Taille d'écriture : 48 échantillons (1 ms) si le bloc s'y prête, sinon le plus grand pas
    commun de 48 et du bloc (>= 16), sinon le bloc entier (exception assumée)."""
    g = math.gcd(int(block_samples), 48)
    return g if g >= 16 else int(block_samples)


class FlowIn:
    __slots__ = ("name", "reader", "state", "next_try", "attempt", "none_since", "last_ok",
                 "next_poll", "reads", "misses", "reopens", "recreated", "errors", "last_error",
                 "channels")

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

    def info(self):
        return {"state": self.state, "reads": self.reads, "misses": self.misses,
                "reopens": self.reopens, "recreated": self.recreated, "errors": self.errors,
                "channels": self.channels, "last_error": self.last_error}


class OutPort:
    """Une sortie MXL : un flux, un index contigu."""

    def __init__(self, io, oid, name, channels):
        self.io, self.oid, self.name, self.channels = io, oid, name, int(channels)
        self.writer = None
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
            self.writer = self.io.mxl.AudioWriter(self.io.instance(), self.name,
                                                  channels=self.channels, sample_rate=FS,
                                                  index_mode="tai")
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
            self.last_error = "largeur %d reçue, %d attendue" % (data.shape[0], self.channels)
            return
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
    def __init__(self, mxl, domain, log=print):
        self.mxl, self.domain, self.log = mxl, domain, log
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
