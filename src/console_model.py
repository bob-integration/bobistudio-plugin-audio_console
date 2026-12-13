# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Modèle de données de la console audio : ids, validation, forme canonique, latence.

Bibliothèque seule (stdlib, fonctions pures, aucune E/S hors lecture de `modules.json`). Le
même fichier est lu par l'orchestrateur (arbre de macros, console éteinte) et par le conteneur.
Spécification : docs/chantiers/CONSOLE_AUDIO.md, § 3 et § 6.

Document : {version, block_samples, strips[], buses[], zones[], inputs[], outputs[], label_levels?}. Voir `validate` pour les règles ;
chaque règle a UN code stable (testé un par un dans tests/verif_console_modele.py).

Forme des champs (précisions du § 3, qui laisse le schéma ouvert) :
  tranche  : {id, label, short, width, input, input_b, input_active, chain[], sends[], direct_outs[], mixminus_out|null}
             input = entrée A (principale), input_b = entrée B (secours) : même forme, chacune son `gain_db`
             (réglage à chaud) ; input_active "a"|"b" (à chaud : fondu enchaîné de 20 ms, jamais de bascule
             automatique — décision de l'exploitant, 2026-10-15)
             short = nom court (afficheurs étroits, pupitres) ; "" = déduit du nom long par l'interface
  input    : {kind:"flow", flow, channels[]}  ou  {kind:"generator", gen:"tone"|"pink", level_dbfs}
             ou  {kind:"bus", bus: <id>} (2026-10-17) : TRANCHE DE RETOUR, la source est un bus INTERNE de la console
             (genres INPUT_BUS_KINDS : aux, groupe, master, matrice — jamais un N-1 ni une écoute). Lue dans le MÊME
             bloc (le bus est calculé avant elle, cf. compute_order), avec la latence du bus (cf. latency_plan).
             Largeur : celle de la tranche ; bus stéréo → tranche mono = (G+D)·½ (la loi d'un départ stéréo vers un
             bus mono), bus mono → tranche stéréo = dupliqué (comme un générateur). Une boucle interne (la tranche
             renvoie, par départ, affectation, groupe, matrice, vers le bus qui l'alimente) est refusée : internal_loop.
  insert   : élément de chaîne de tranche {id e_*, kind:"insert", label, params:{on, ext_latency_ms},
             return:{kind:"flow", src, flow, channels[]}} — autant qu'on veut (2026-10-15). ENVOI = le signal
             juste avant l'insert, signal "<sid>/<eid>" à patcher (sortie « minimale » : au plus tôt) ; RETOUR
             lu sur une prise, au même index que les autres entrées : il revient donc avec la latence
             bloc + marge + traitement externe (ext_latency_ms, déclarée), que la console compense comme un
             module. Inactif (on=false) ou retour absent : le sec passe, retardé d'autant (latence inchangée)
  send     : {id, bus, after, level_db, on}    `after` = id d'un élément de LA chaîne, ou "input" ;
                                               on=false : le départ est ramené à zéro (rampe), level_db conservé
  direct_outs   : [{id d_*, label, after, chain[], compensation}] — autant qu'on veut par tranche (2026-10-15),
                  chacune à son point de prélèvement ; signal "<sid>/<did>". Ancien champ unique `direct_out`
                  migré par canonicalize (une sortie, le patch qui la désignait suit)
  meter_after   : null | "input" | id d'un élément de LA chaîne — où le VU-MÈTRE de la tranche mesure (2026-10-15).
                  null (défaut) = suit le réglage général `strip_meter` du document : "post" = fin de chaîne
                  (après fader et pan), "pre" = avant le premier mute/fader (comme le PFL : on voit le niveau d'une
                  tranche coupée). Le général se change À CHAUD (le moteur mesure aux deux points, cf. engine.py)
  mixminus_out  : {bus, chain[], compensation, talk}   (chaîne APRÈS la soustraction ; talk = ORDRE, momentané)
  key (élément comp / gate / duck, 0.4.43, structure ; OBLIGATOIRE et jamais self sur un duck, 0.4.70) : {kind: "self"} | {kind: "signal", src: <tranche | groupe | master | aux |
             matrice>} (pris en FIN de chaîne de la source ; un bloc de retard si la source est calculée après) |
             {kind: "flow", src: <prise>, flow, channels[1|2]} (patché dans la grille) ; params.key_hpf : coupe-bas du key
  input_mode : tranche stéréo, après la bascule A/B (0.4.42, structure) : normal | swap (G↔D) | left (G sur les deux) |
             right | mono ((G+D)·√½ sur les deux) | ms (M/S → G/D : G = (M+S)·√½, D = (M−S)·√½ ; M sur le 1er canal)
  vcas     : [{id v_*, label, short, level_db, mute, vcas}] (0.4.36) — groupes de COMMANDE, sans signal ; `vcas`
             (tranche, groupe, aux, VCA) = SES VCA, une LISTE d'ids (décision du 18/10 : un élément peut appartenir à
             PLUSIEURS VCA ; l'ancien champ unique `vca` est migré par canonicalize, et encore LU partout — cf.
             vca_parents). Gain effectif = somme en dB des niveaux de l'ENSEMBLE de ses VCA et de leurs ancêtres,
             chacun compté UNE fois (un ancêtre commun à deux chemins aussi), plafond +12, −∞ absorbant ; coupé si
             UN de cet ensemble est coupé (vca_effect). Le gain se plie dans le fader du membre, le mute dans son
             mute (jamais écrits) ; tranche `mute_safe` : le mute d'un VCA ne la coupe pas. Imbrication ≤ 3 (plus
             long chemin), cycles refusés.
  mixminus (bus): `follow` = id d'un master | groupe | aux, ou null (0.4.32). Le N-1 SUIT ce bus : canonicalize lui
                  donne, dans chaque tranche qui y arrive (affectation directe, départ aux, ou affectation à un groupe
                  routé vers lui), un départ MIROIR {…, mirror: <id du départ suivi>} — même prise, même niveau ; le moteur
                  lie son gain à celui du départ suivi (marche / arrêt et niveau À CHAUD). Le fader d'un groupe n'est pas
                  reproduit. null : départs manuels, comme avant.
  inputs   : [{id i_*, label, short, flow}] — les FLUX D'ENTRÉE de la console (prises), branchés sur la page
             Câbles AU NIVEAU FLUX (un flux de 8 canaux par prise). Une entrée de tranche (A, B) ou l'ordre
             désigne une prise (`src`) et ses canaux ; son `flow` en est recopié par canonicalize (le moteur
             lit `flow`) : rebrancher une prise suit partout. Document d'avant : une prise par flux distinct.
  outputs  : [{id o_*, label, short, channels: 8, patch: [{ch 0..7, src, c}]}] — les FLUX DE SORTIE
             publiés (décision 2026-10-15) : 8 canaux, remplis par le patch ; `src` = un signal de
             `signals(doc)` (id de bus, "<sid>/<did>" d'une sortie directe, "<sid>/mixminus_out"), `c` = son canal.
             bus.expose (master, écoute) : le bus a EN PLUS son propre flux de 8 canaux (bus sur 1..largeur).
             Les signaux eux-mêmes ne sont plus publiés : seuls `outputs` et les bus exposés le sont.
  label_levels : {long: 2..9|null, short: 2..9|null} — niveau de la page Libellés que remplit le nom
             long / court de chaque sortie, LIÉ dans les deux sens (orchestrateur, app/label_sync.py)
  bus      : {id, kind, label, short, width, chain[], output, compensation?, route_to[]?, sources[]?, pfl?, fallback?}
             output : TOUJOURS vrai hors N-1 (décision 2026-10-14 : un bus sans sortie n'a pas de raison
             d'être) — canonicalize l'impose ; le moteur sait encore traiter false (anciens documents)
  matrix   : sources = [{bus, level_db, on}]   on=false : la source est coupée en rampe, son niveau conservé (0.4.32)
  module   : params.bypass (bool, vivant) : passe-plat à latence INCHANGÉE (cf. engine.py)
  listen   : bus d'ÉCOUTE = un monitoring ; AUTANT QU'ON VEUT (2026-10-15 : un par défaut, chaque exploitant
             utilise celui-là ou crée le sien). Chacun porte SA sélection `solo` {id tranche|bus: bool} (PFL),
             son `mode` "pfl" | "afl", ses contrôles de moniteur, son `fallback` et son flux. Ancienne forme
             (`pfl` sur la tranche / le bus, `listen_mode` du document) : migrée vers le PREMIER bus d'écoute,
             et ces chemins restent adressables (alias du moteur) — les macros d'avant marchent toujours.
             `externals` [{id e_*, label, input:{kind flow, src, flow, channels[largeur]}}] : SOURCES D'ÉCOUTE
             EXTERNES du monitoring (off-air, PGM d'une autre régie…), lues sur une prise ; `fallback` = un bus
             OU l'une d'elles. Lue au plus tôt, jamais alignée (c'est de l'écoute) : rien ne l'attend.
  talkback : {input:{kind:"flow", flow, channels[1|2]} | {kind:"web", channels:[0]}, level_db, dim_db}   (optionnel)
  écoute   : bus `listen` = {level_db, dim, dim_db, mono, cut} (contrôles de moniteur, appliqués EN SORTIE du bus) ;
             document : `listen_mode` "pfl" | "afl" (prise PFL avant fader, AFL = fin de chaîne : ce qui va au mix)
  gen      : SURIMPRESSION du générateur (2026-10-15), tranches et bus GEN_KINDS : {on, sig "tone"|"pink"|"voice",
             level_dbfs, say "long"|"short"|"custom", text, lang "fr"|"en"}, tout à chaud (macros). « voice » =
             IDENTIFICATION VOCALE : le nom (ou `text`) synthétisé par l'orchestrateur (service tts, optionnel)
             et rejoué en boucle par le runtime (flux fictif VOICE_PREFIX + id). Tranche : remplace son entrée (A/B), traverse traitements et
             fader ; bus : remplace sa sortie, après sa chaîne (niveau fixe). Fondu de 20 ms ; coupé, rien
             n'est calculé. Le câblage reste en place : on identifie une tranche ou un départ sans rien débrancher.
  strip_meter : "post" | "pre" — point de mesure des tranches dont `meter_after` est null (réglage à chaud)
  afv      : AUDIO SUIT LA VIDÉO (2026-10-16). Tranche, groupe, aux : {on, open, closed_db, ramp_ms, own, in_delay_ms,
             in_ms, out_delay_ms, out_ms, shape, follow[], sources[]}.
             CE QUI OUVRE (2026-10-18, structure, lu par l'orchestrateur seul, app/afv.py) : le TALLY d'une SOURCE
             VIDÉO sur un niveau choisi. `follow` = [référence de source vidéo] — la référence STABLE du modèle de
             tally et de la page Libellés (nom de flux, ou "port:<id>" d'un port de projet), jamais un vmid. En plus,
             l'orchestrateur suit d'office la source vidéo à laquelle la page Libellés rattache le flux audio de
             l'entrée de la tranche (`parent_shm`). `sources` = [{mixer, input}] : ANCIENNE forme (référence de
             mélangeur "role:…" | "uuid:…" + entrée 1..64), toujours suivie telle quelle. Une tranche suit plusieurs
             sources (ouverte si L'UNE est à l'antenne). La console n'interprète aucune de ces références.
             `on` : la tranche suit (sinon AFV sans effet) ; `open` (MOMENTANÉ) : ouverte / fermée, posé par
             l'orchestrateur ; `ramp_ms` (MOMENTANÉ) : ANCIEN contrat (durée imposée par un fondu vidéo), accepté et
             IGNORÉ depuis le 2026-10-18 — la transition est TOUJOURS celle qui est réglée.
             TRANSITION (2026-10-18) : ouverture (entrante) = attente `in_delay_ms` puis montée en `in_ms` ; fermeture
             (sortante) = attente `out_delay_ms` puis descente en `out_ms` ; `closed_db` niveau fermé (−120 = −∞) ;
             `shape` loi de la courbe (AFV_SHAPES ; "classic" = t², la loi d'avant). Comptées depuis le changement
             d'état (la coupe). Une attente NÉGATIVE (commencer avant la coupe) n'a de sens qu'en mode "pgm_pvw" (la
             source s'ouvre dès qu'elle passe en préparation) : la console l'applique comme 0, et en "pgm" l'interface
             dit pourquoi. Défauts au niveau du DOCUMENT (`afv.<champ>`) ; `own` = vrai : le nœud a SA transition
             (ses champs), sinon celle de la console (cf. afv_transition). Migration (canonicalize, idempotente) :
             l'ancien `fade_ms` devient in_ms = out_ms, attentes 0, loi "classic" — le même fondu qu'avant.
             Le gain se plie dans le fader comme un VCA (fader jamais écrit), compté en blocs (cf. engine.py).
             Exige un fader.
             Document : afv = {enabled, mode "pgm"|"pgm_pvw", tally?, + les défauts de la transition} ;
             enabled=false rouvre tout (en fondu). `follow_transition` (fondu calé sur la transition vidéo) est
             RETIRÉ (2026-10-18, décision de l'exploitant : on ne suit pas une transition vidéo) : canonicalize l'ôte.
             NIVEAU DE TALLY (structure, lu par l'orchestrateur seul) : `afv.tally` (console) et `<nœud>.afv.tally`.
             "level:<uuid>" = un NIVEAU du modèle de tally de l'orchestrateur (TSL, IS-07, nos mélangeurs qui
             émettent : tous des écrivains du même modèle) ; "mixer" = lecture directe du /state des mélangeurs
             (défaut historique, et le seul chemin des anciennes `sources`). Nœud : "" (ou absent) = celui de la
             console. Champ facultatif, jamais posé par la forme canonique.
  align_groups : [{id g_*, label}] — GROUPES DE CALAGE (2026-10-15), au moins un ; tranche `align` = id d'un
             groupe ou "free" (Libre). La phase est gardée DANS un groupe, aucun retard n'est ajouté ENTRE
             groupes (cf. latency_plan). Défaut : un groupe « g_main » (libellé "" = « Principal » à l'écran),
             toutes les tranches dedans = la règle d'avant.
             `read_delay_samples` (2026-10-28, facultatif, entier dans [0, READ_DELAY_MAX], absent = 0) : DÉLAI DE
             LECTURE du groupe — les flux de ses tranches sont lus à « maintenant − marge − délai ». Pour une source qui
             livre plus tard que les autres (capture SDI : l'audio arrive par paquets d'une image) : seul ce groupe
             attend, l'échéance de la console et les autres groupes ne bougent pas. Compté dans la latence des sorties
             (latency_report). Un flux lu par des tranches de groupes différents est lu au plus grand de leurs délais.
             `mode` (2026-11-07, facultatif) : "follow" = AU FIL DE L'EAU — lecteurs, cartouchier, retours : chaque flux
             du groupe est lu derrière SA tête d'écriture, délai AUTOMATIQUE (tools/audio_rt.c follow_*, runtime.Follow),
             jamais calé sur les autres groupes ; `read_delay_samples` y est ignoré, et la latence publiée du groupe
             ne compte pas ce délai variable. Absent (ou "aligned") = calé : délai réglé par l'opérateur. Un flux lu
             aussi par un groupe calé reste calé (le calage l'emporte).
  automix_groups : [{id a_*, label, on, mode, hold, ambient, ambient_db, range_db, attack_ms, release_ms,
             threshold_dbfs}] — MIXAGE AUTOMATIQUE de micros (2026-10-16). Tranche `automix` = id d'un groupe ou null,
             `automix_weight` (dB, posé sur les membres) = son poids, `automix_mode` (auto | override | mute, posé sur les
             membres, 0.4.141) = son rôle : dans le partage, plein gain hors partage, coupé par l'automix.
             `mode` (0.4.141) : "share" = PARTAGE PUR, sans seuil (défaut d'un groupe neuf ; attack / release /
             threshold sans effet, constantes fixes du moteur) ; "gate" = la loi d'origine, à seuil (un groupe d'avant
             0.4.141, reconnu à son `threshold_dbfs` déjà posé, la garde : cf. _canon_automix). `hold` = maintien du
             dernier micro ; `ambient` / `ambient_db` = protection d'ambiance (référence adaptative, partage pur). Le gain se répartit entre les membres selon qui parle, somme des gains en
             PUISSANCE constante (Σ g² = 1 : bruit de fond et repisse ne montent pas quand plusieurs micros sont
             ouverts) ; un membre inactif descend au plus de `range_db`. Niveau mesuré AVANT le fader (point du PFL),
             gain appliqué juste après le fader (et le mute, s'il le suit) : cf. `automix_tap` et engine.py.
             Membres : tranches à fader seulement ; tous les réglages du groupe et le poids sont À CHAUD (macros).
  scenes   : SCÈNES (2026-10-17) [{id q_*, number, name, fade_ms, switch_at "end"|"start", scope null|[ids], values, sends,
             labels}] (forme et contenu : src/scenes.py) ; scene_current = id | null ; scene_defaults = {fade_ms, switch_at} ;
             safe = {id tranche|bus|VCA: ["all"] | [outils SAFE_TOOLS]} (protection COMMUNE au rappel). Rien de tout ça n'est
             structure : écrit en place par les endpoints /scenes/* et /safe, gardé tel quel par une édition de structure
             (carry_scenes) ; un document sans ces champs reçoit des valeurs vides (migration douce).
  color    : tranche et bus (2026-10-17) : un nom de la PALETTE FERMÉE `COLORS` ou null (défaut, migration douce d'un
             document sans couleur) — jamais un code hexadécimal : l'interface traduit le nom en jeton invariant par
             thème (« la tranche rouge » doit désigner la même chose sur tous les écrans). Réglable À CHAUD par /set
             (`strips.<id>.color`, écrit en place comme un libellé de scène, sans recompiler), rappelé par les scènes.
"""
import copy
import json
import math
import os
import re
import secrets

_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
_ID_RE = re.compile(r"^[a-z0-9]+$")

PREFIX_STRIP, PREFIX_BUS, PREFIX_ELEMENT = "s_", "b_", "e_"
PREFIX_MODULE, PREFIX_SEND, PREFIX_ZONE = "m_", "x_", "z_"
PREFIX_OUTPUT, PREFIX_INPUT, PREFIX_DIRECT, PREFIX_ALIGN = "o_", "i_", "d_", "g_"
PREFIX_VCA = "v_"
PREFIX_AUTOMIX = "a_"
PREFIX_SCENE = "q_"
PREFIXES = (PREFIX_STRIP, PREFIX_BUS, PREFIX_ELEMENT, PREFIX_MODULE, PREFIX_SEND, PREFIX_ZONE, PREFIX_OUTPUT, PREFIX_INPUT,
            PREFIX_DIRECT, PREFIX_ALIGN, PREFIX_VCA, PREFIX_AUTOMIX, PREFIX_SCENE)
# SCENES (2026-10-17, docs/chantiers/CONSOLE_MEMOIRES.md): the console's VALUES, recalled live with a fade. They live
# in the document (persisted with it) but are NOT structure: no recompile, no version bump; a structure edit always
# keeps the live ones (cf. carry_scenes). `safe` = recall protection per strip / bus / VCA, whole or by tool.
SCENE_SWITCH_AT = ("end", "start")
SCENE_MAX = 500
SCENE_FADE_MAX_MS = 600000
SCENE_NAME_MAX = 80
SCENE_NUMBER_MAX = 100000
COLORS = ("red", "orange", "yellow", "green", "cyan", "blue", "violet", "pink", "gray")   # palette FERMÉE (2026-10-17)
SAFE_ALL = "all"
SAFE_TOOLS = ("fader", "mute", "pan", "trim", "input", "eq", "dyn", "filter", "gain", "plugins", "inserts", "sends",
              "gen", "automix", "outs", "name")
SCENE_FIELDS = ("scenes", "safe", "scene_current", "scene_defaults")
# Mixage automatique (2026-10-16) : réglages d'un groupe (champs `automix_group.<f>` de la bibliothèque), tous à chaud
AUTOMIX_FIELDS = ("on", "range_db", "attack_ms", "release_ms", "threshold_dbfs", "mode", "hold", "ambient", "ambient_db")
AUTOMIX_LEGACY_MODE = "gate"       # loi d'un groupe d'avant 0.4.141 (cf. _canon_automix)
# VCA (0.4.36, docs/chantiers/CONSOLE_VCA.md) : groupes de COMMANDE, aucun signal. Membres : tranches, groupes, aux,
# autres VCA (imbrication ≤ VCA_MAX_DEPTH). Un membre peut être dans PLUSIEURS VCA (18/10) : liste `vcas` côté membre.
VCA_MEMBER_KINDS = ("group", "aux")
# Mode d'entrée d'une tranche STÉRÉO (0.4.42), appliqué juste après la bascule A/B : structure.
INPUT_MODES = ("normal", "swap", "left", "right", "mono", "ms")
# Key / sidechain (0.4.43) : ce qu'écoute le détecteur d'un compresseur / gate (`key` de l'élément de chaîne).
KEY_MODULES = ("comp", "gate", "duck")
# Ducker (0.4.70) : écouter son propre signal n'a pas de sens (il se baisserait lui-même) — le key est OBLIGATOIRE et
# n'est jamais « self ». Pas de défaut implicite : l'interface choisit la source au moment de l'ajout.
KEY_REQUIRED = ("duck",)
KEY_KINDS = ("self", "signal", "flow")
KEY_SIGNAL_KINDS = ("group", "master", "aux", "matrix")      # bus utilisables comme key (+ toute tranche)
VCA_MAX_DEPTH = 3
# AUDIO SUIT LA VIDÉO (AFV, 2026-10-16) : une COUCHE DE GAIN par tranche / groupe / aux, pliée dans le fader comme
# les VCA (le fader du membre n'est jamais écrit). Cf. `afv_gain` et engine.py (_afv_*).
AFV_KINDS = ("group", "aux")                               # bus qui peuvent suivre la vidéo (et toutes les tranches)
AFV_TRANSITION = ("in_delay_ms", "in_ms", "out_delay_ms", "out_ms", "shape", "closed_db")   # la transition (2026-10-18)
AFV_LIVE = ("on", "open", "ramp_ms", "own", "hold") + AFV_TRANSITION   # réglables à chaud (`sources`, `follow` = structure)
AFV_MOMENTARY = ("open", "ramp_ms", "hold")                # pilotés à chaud (orchestrateur, surface), jamais persistés
# `hold` (2026-10-29) : une surface de contrôle dont le fader motorisé suit l'AFV la force OUVERTE tant que l'opérateur
# tient le fader. Bail : sans nouvelle écriture pendant AFV_HOLD_S il retombe seul (surface débranchée en plein geste).
AFV_HOLD_S = 1.0
AFV_DOC_FIELDS = ("enabled", "mode") + AFV_TRANSITION      # document : interrupteur, règle, défauts de la transition
AFV_RETIRED_DOC = ("follow_transition",)                   # champs du document retirés (canonicalize les ôte)
AFV_LEGACY_NODE = ("fade_ms",)                             # ancien champ de nœud, migré (alias à chaud, cf. engine)
AFV_SHAPES = ("classic", "linear", "power", "scurve")      # code C = rang dans ce tuple (audio_plan.c, OP_AFV_APPLY)
AFV_MAX_SOURCES = 32
AFV_REF_RE = re.compile(r"^(?![0-9]+$)[A-Za-z0-9_.:/-]{1,200}$")   # source vidéo suivie : nom de flux, port:<id> — JAMAIS
#                                                          un nombre seul (un vmid est jetable : refusé)
AFV_TALLY_RE = re.compile(r"^(mixer|level:[A-Za-z0-9_.-]{1,100})$")   # source de tally (structure ; "" = défaut)


def afv_tally_ok(v):
    """`afv.tally` d'une console ou d'un nœud : "" (défaut / celui de la console), "mixer" ou "level:<uuid>"."""
    return isinstance(v, str) and (v == "" or bool(AFV_TALLY_RE.match(v)))
FREE = "free"                                              # tranche Libre : un groupe de calage à elle seule
DEFAULT_ALIGN = "g_main"                                   # id du groupe de calage créé par défaut (déterministe)
OUT_CHANNELS = 8                                           # tout flux de sortie : 8 canaux (2026-10-15)
EXPOSE_KINDS = ("master", "listen")                       # bus qui peuvent avoir leur propre flux

BUS_KINDS = ("group", "master", "aux", "matrix", "mixminus", "listen")
# Source d'une tranche lue sur un BUS de la console (tranche de retour d'effet, 2026-10-17). Permis : tout bus qui porte
# UN mix et une chaîne. Exclus : le N-1 (pas un signal : une somme différente par tranche, `mixminus_out`) et l'écoute
# (un contrôle, calculé en dernier, dont les entrées suivent des gestes momentanés — PFL — que la validation ne voit pas).
INPUT_BUS_KINDS = ("aux", "group", "master", "matrix")
SEND_TARGETS = ("group", "master", "aux", "mixminus")      # jamais une matrice
# Vers un groupe ou un master, un départ est une AFFECTATION (décision 2026-10-16) : en fin de chaîne,
# 0 dB, un seul par bus — seul `on` se règle. Aux et N-1 gardent prise et niveau.
ASSIGN_KINDS = ("group", "master")
FOLLOW_KINDS = ("master", "group", "aux")                    # ce qu'un N-1 peut suivre (`follow`)
MATRIX_SOURCES = ("master", "group", "aux")
SLOT_ELEMENTS = ("trim", "mute", "fader", "pan")           # éléments uniques
COMPENSATIONS = ("aligned", "minimal", "direct")
# « direct » (2026-10-18) : AUCUN calage dans le bus — chaque source y entre avec la latence de SON chemin, rien en
# sortie. Réservé aux bus qui ne reviennent pas au programme et dont la latence compte plus que la phase : retours
# casque / ear-monitor (aux) et écoute. Un groupe nourrit un master (le programme) : pas de « direct ».
DIRECT_KINDS = ("aux", "listen")
PFL_KINDS = ("group", "master", "aux", "matrix")          # bus qui portent `pfl` (une chaîne, donc un fader)
GEN_KINDS = ("group", "master", "aux", "matrix")          # bus qui portent une surimpression `gen` (en sortie)
GEN_FIELDS = ("on", "sig", "level_dbfs", "say", "text", "lang")
LISTEN = "listen"
LISTEN_FIELDS = ("level_db", "dim", "dim_db", "mono", "cut")   # contrôles de moniteur du bus d'écoute
LISTEN_MOMENTARY = ("dim", "cut")                              # jamais persistés (cf. without_momentary)
INPUT = "input"                                            # point de prélèvement « à l'entrée »
# Console made from the 0.4.139+ deploy defaults and never structured since: `setup: "pending"` (creation wizard,
# src/templates.py). Kept by canonicalize like any unknown field; dropped by every structure the runtime validates /
# applies (an applied structure = a configured console). A document without it is never pending.
SETUP_FIELD = "setup"


def new_id(prefix, taken=()):
    """Id aléatoire court préfixé, absent de `taken`. Si `taken` est un set, l'id y est ajouté."""
    if prefix not in PREFIXES:
        raise ValueError("préfixe inconnu : %r" % (prefix,))
    while True:
        cand = prefix + "".join(secrets.choice(_ALPHABET) for _ in range(4))
        if cand not in taken:
            if hasattr(taken, "add"):
                taken.add(cand)
            return cand


def load_library(path=None):
    """Charge la bibliothèque de modules (par défaut ../modules.json)."""
    if path is None:
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "modules.json")
    with open(path, encoding="utf-8") as f:
        return json.load(f)


# ───────────────────────── validation ─────────────────────────

def _err(errs, code, path, message, *args):
    """Une erreur : `code` STABLE, `path`, `message` (forme canonique française, pour les journaux et l'API) et
    `params` = les valeurs du message, dans l'ordre : l'interface compose la phrase dans la langue du lecteur à
    partir du code et de ces valeurs (clés plugin.audio_console.verr.<code>, {0} {1}…), jamais à partir du texte."""
    errs.append({"code": code, "path": path, "message": message % args if args else message,
                 "params": [a if isinstance(a, (int, float)) and not isinstance(a, bool) else str(a) for a in args]})


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


_MAP_KEY = re.compile(r"^[A-Za-z0-9_]{1,47}$")


def _check_value(spec, v, path, errs):
    t = spec.get("type")
    if t == "bool":
        if not isinstance(v, bool):
            _err(errs, "bad_param_type", path, "booléen attendu")
    elif t == "enum":
        if v not in spec["options"]:
            _err(errs, "bad_enum", path, "valeur hors de %s", spec["options"])
    elif t in ("float", "int"):
        if not _is_num(v) or (t == "int" and not (isinstance(v, int) or float(v).is_integer())):
            _err(errs, "bad_param_type", path, "%s attendu", t)
        elif not (spec["min"] <= v <= spec["max"]):     # NaN échoue aussi
            _err(errs, "param_out_of_range", path,
                 "%r hors de [%s, %s]", v, spec["min"], spec["max"])
    elif t == "map":                                    # réglages d'un plugin tiers : {symbole: nombre}
        if not isinstance(v, dict):
            _err(errs, "bad_param_type", path, "objet attendu")
        elif len(v) > spec.get("max_entries", 256):
            _err(errs, "too_many_entries", path, "%d entrées au plus", spec.get("max_entries", 256))
        else:
            for k, x in v.items():
                if not (isinstance(k, str) and _MAP_KEY.match(k)):
                    _err(errs, "bad_map_key", "%s.%s" % (path, k), "symbole attendu ([A-Za-z0-9_], 47 au plus)")
                elif not _is_num(x) or not math.isfinite(x):
                    _err(errs, "bad_param_type", "%s.%s" % (path, k), "nombre fini attendu")
    elif t == "str":
        if not isinstance(v, str):
            _err(errs, "bad_param_type", path, "texte attendu")
        elif len(v) > spec.get("max_len", 1000):
            _err(errs, "text_too_long", path, "%d caractères au plus", spec.get("max_len", 1000))


def _check_params(specs, params, path, errs):
    if not isinstance(params, dict):
        _err(errs, "bad_param_type", path, "objet attendu")
        return
    for k, v in params.items():
        p = "%s.%s" % (path, k)
        spec = specs.get(k)
        if spec is None:
            _err(errs, "unknown_param", p, "paramètre inconnu")
        elif spec.get("type") == "group":
            _check_params(spec["params"], v, p, errs)
        else:
            _check_value(spec, v, p, errs)


def _chain_items(item):
    """Éléments d'une chaîne : (liste, chemin) pour tout objet portant une chaîne."""
    return item.get("chain") if isinstance(item.get("chain"), list) else []


def _check_chain(chain, path, scope, lib, errs, seen):
    """scope = "strip" | "bus". `seen` : set d'ids (unicité globale, préfixe) géré par l'appelant."""
    kinds_seen = set()
    for n, el in enumerate(chain):
        p = "%s.%d" % (path, n)
        if not isinstance(el, dict):
            _err(errs, "bad_element", p, "objet attendu")
            continue
        kind = el.get("kind")
        _check_id(el.get("id"), PREFIX_MODULE if kind == "module" else PREFIX_ELEMENT, p, errs, seen)
        if kind == "module":
            spec = lib["modules"].get(el.get("type"))
            if spec is None:
                _err(errs, "unknown_module", p, "type de module inconnu : %r", el.get("type"))
                continue
            _check_params(spec["params"], el.get("params", {}), p + ".params", errs)
        elif kind in lib["elements"]:
            spec = lib["elements"][kind]
            if scope not in spec["scope"]:
                _err(errs, "element_not_allowed", p, "%s interdit dans ce type de chaîne", kind)
            if kind in kinds_seen and not spec.get("multiple"):
                _err(errs, "unique_element", p, "%s déjà présent dans la chaîne", kind)
            kinds_seen.add(kind)
            _check_params(spec["params"], el.get("params", {}), p + ".params", errs)
        else:
            _err(errs, "unknown_element_kind", p, "kind inconnu : %r", kind)


def _check_id(v, prefix, path, errs, seen):
    if not isinstance(v, str) or not v:
        _err(errs, "missing_id", path, "id absent")
        return
    if not v.startswith(prefix) or not _ID_RE.match(v[len(prefix):] or "!"):
        _err(errs, "bad_prefix", path, "id %r : préfixe %s + [a-z0-9]+ attendu", v, prefix)
    if v in seen:
        _err(errs, "duplicate_id", path, "id %r déjà utilisé", v)
    seen.add(v)


def _check_compensation(obj, allow_minimal, path, errs, allow_direct=False):
    c = obj.get("compensation", "aligned")
    if c not in COMPENSATIONS:
        _err(errs, "bad_compensation", path + ".compensation", "aligned|minimal|direct attendu")
    elif c == "direct" and not allow_direct:
        _err(errs, "direct_not_allowed", path + ".compensation",
             "« direct » réservé aux aux et aux bus d'écoute")
    elif c == "minimal" and not allow_minimal:
        _err(errs, "compensation_not_allowed", path + ".compensation",
             "« minimal » réservé aux sorties qui ne reviennent pas au programme "
             "(aux, groupe, sortie directe, sortie N-1)")


def _check_input(inp, width, path, lib, errs, buses=None):
    """`buses` = {id: genre} : seule une entrée de TRANCHE (A, B) le passe — ailleurs une entrée « bus » est refusée."""
    if not isinstance(inp, dict):
        _err(errs, "bad_input", path, "objet attendu")
        return
    kind = inp.get("kind", "flow" if "flow" in inp else None)
    if kind == "bus":
        b = inp.get("bus")
        if buses is None:
            _err(errs, "bad_input", path, "entrée de bus permise sur une tranche seulement")
        elif not isinstance(b, str) or b not in buses:
            _err(errs, "input_bus_unknown", path + ".bus", "bus %r inconnu", b)
        elif buses[b] not in INPUT_BUS_KINDS:
            _err(errs, "input_bus_kind", path + ".bus", "un %s ne peut pas être la source d'une tranche (%s)",
                 buses[b], ", ".join(INPUT_BUS_KINDS))
    elif kind == "flow":
        ch = inp.get("channels")
        # "" = entrée NON CÂBLÉE (débranchée depuis la page Câbles) : silence, sans compteur de
        # blocs manqués — ce n'est pas une panne, c'est un état voulu.
        if not isinstance(inp.get("flow"), str):
            _err(errs, "bad_input", path + ".flow", "nom de flux (texte) attendu, \"\" = non câblée")
        if (not isinstance(ch, list) or not all(isinstance(c, int) and not isinstance(c, bool) and c >= 0
                                                for c in ch)):
            _err(errs, "bad_input", path + ".channels", "liste d'indices >= 0 attendue")
        elif isinstance(width, int) and len(ch) != width:
            _err(errs, "width_channels", path + ".channels",
                 "%d canal(aux) pour une largeur %d", len(ch), width)
    elif kind == "generator":
        f = lib["inputs"]["generator"]["fields"]
        _check_params({"gen": f["gen"], "level_dbfs": f["level_dbfs"]},
                      {k: v for k, v in inp.items() if k not in ("kind", "gain_db")}, path, errs)
    else:
        _err(errs, "bad_input", path, "kind d'entrée inconnu : %r", kind)
    if "gain_db" in inp and "input.gain_db" in lib.get("fields", {}):
        _check_params({"gain_db": lib["fields"]["input.gain_db"]}, {"gain_db": inp["gain_db"]}, path, errs)


def _check_talkback(tb, library, errs):
    """talkback : {input:{kind:"flow", flow, channels[1|2]}, level_db, dim_db} ; flow "" = non câblé."""
    if not isinstance(tb, dict):
        _err(errs, "bad_talkback", "talkback", "objet attendu")
        return
    inp = tb.get("input", {})
    ip = "talkback.input"
    if isinstance(inp, dict) and inp.get("kind") == "web":
        # micro du navigateur : audio reçu en HTTP (POST /talk.pcm), mono 48 kHz, un seul canal
        if inp.get("channels", [0]) != [0]:
            _err(errs, "talkback_channels", ip + ".channels", "micro web : un seul canal, [0]")
    elif not isinstance(inp, dict) or inp.get("kind", "flow") != "flow":
        _err(errs, "bad_input", ip, "entrée de type flux ou web attendue")
    else:
        ch = inp.get("channels", [0])
        if not isinstance(inp.get("flow", ""), str):
            _err(errs, "bad_input", ip + ".flow", "nom de flux (texte) attendu, \"\" = non câblé")
        if (not isinstance(ch, list) or not all(isinstance(c, int) and not isinstance(c, bool) and c >= 0
                                                for c in ch)):
            _err(errs, "bad_input", ip + ".channels", "liste d'indices >= 0 attendue")
        elif len(ch) not in (1, 2):
            _err(errs, "talkback_channels", ip + ".channels", "1 ou 2 canaux (mono ou stéréo)")
    f = library["fields"]
    _check_params({"level_db": f["talkback.level_db"], "dim_db": f["talkback.dim_db"]},
                  {k: v for k, v in tb.items() if k in ("level_db", "dim_db")}, "talkback", errs)


SHORT_MAX = 12


INSERT = "insert"


def width_before(strip, eid):
    """Largeur du signal JUSTE AVANT l'élément `eid` de la chaîne d'une tranche (2 après un pan)."""
    w = strip.get("width", 1)
    for e in strip.get("chain") or []:
        if not isinstance(e, dict):
            continue
        if e.get("id") == eid:
            return w
        if e.get("kind") == "pan":
            w = 2
    return w


def strip_inserts(strip):
    return [e for e in strip.get("chain") or [] if isinstance(e, dict) and e.get("kind") == INSERT]


def signals(doc):
    """{id de signal: largeur} — tout ce que la console peut mettre dans un flux de sortie : chaque bus
    hors N-1 (son mix), la sortie directe et le retour N-1 de chaque tranche qui en a."""
    out = {}
    buses = {b.get("id"): b for b in doc.get("buses", []) if isinstance(b, dict)}
    for b in buses.values():
        if b.get("kind") in BUS_KINDS and b.get("kind") != "mixminus":
            out[b["id"]] = b.get("width", 1)
    for s in doc.get("strips", []):
        if not isinstance(s, dict):
            continue
        for do in s.get("direct_outs") or []:
            if isinstance(do, dict):
                out["%s/%s" % (s.get("id"), do.get("id"))] = s.get("width", 1)
        for e in strip_inserts(s):                       # envoi d'insert
            out["%s/%s" % (s.get("id"), e.get("id"))] = width_before(s, e.get("id"))
        mo = s.get("mixminus_out")
        if mo and mo.get("bus") in buses:
            out["%s/mixminus_out" % s.get("id")] = buses[mo["bus"]].get("width", 1)
    return out


def _check_outputs(doc, errs, seen):
    sig = signals(doc)
    for n, o in enumerate(doc.get("outputs", [])):
        p = "outputs.%d" % n
        if not isinstance(o, dict):
            _err(errs, "bad_output", p, "objet attendu")
            continue
        _check_id(o.get("id"), PREFIX_OUTPUT, p, errs, seen)
        _check_short(o, p, errs)
        if o.get("channels", OUT_CHANNELS) != OUT_CHANNELS:
            _err(errs, "output_channels", p + ".channels", "%d canaux par flux de sortie", OUT_CHANNELS)
        used = set()
        for m, x in enumerate(o.get("patch", [])):
            xp = "%s.patch.%d" % (p, m)
            ch = x.get("ch") if isinstance(x, dict) else None
            if not (isinstance(ch, int) and not isinstance(ch, bool) and 0 <= ch < OUT_CHANNELS):
                _err(errs, "patch_channel", xp + ".ch", "canal 0 à %d attendu", OUT_CHANNELS - 1)
                continue
            if ch in used:
                _err(errs, "patch_duplicate", xp + ".ch", "canal %d déjà patché", ch + 1)
            used.add(ch)
            src, c = x.get("src"), x.get("c", 0)
            if src not in sig:
                _err(errs, "patch_source_unknown", xp + ".src", "signal %r inconnu", src)
            elif not (isinstance(c, int) and not isinstance(c, bool) and 0 <= c < sig[src]):
                _err(errs, "patch_channel", xp + ".c", "canal %r hors du signal %s (largeur %d)", c, src, sig[src])


def _check_color(o, path, errs):
    if o.get("color") is not None and o.get("color") not in COLORS:
        _err(errs, "bad_color", path + ".color", "couleur : %s ou null", ", ".join(COLORS))


def color_value(v):
    """Couleur ACCEPTÉE d'un réglage (/set, scène) : un nom de COLORS, ou None pour "" / "none" / null.
    ValueError sinon (jamais un code libre)."""
    if v in (None, "", "none"):
        return None
    if v in COLORS:
        return v
    raise ValueError("bad_color")


def _check_short(o, path, errs):
    if "short" in o and (not isinstance(o["short"], str) or len(o["short"]) > SHORT_MAX):
        _err(errs, "bad_short", path + ".short", "nom court : texte de %d caractères au plus", SHORT_MAX)


def _check_gen(g, p, library, errs):
    if not isinstance(g, dict) or set(g) - set(GEN_FIELDS):
        _err(errs, "bad_gen", p + ".gen", "{on, sig, level_dbfs} attendu")
        return
    _check_params({k: library["fields"]["gen." + k] for k in GEN_FIELDS}, g, p + ".gen", errs)


def _afv_specs(library, names):
    return {k: library["fields"]["afv." + k] for k in names}


def _check_afv(doc, strips, buses, library, errs):
    """AFV : document (`afv` racine) et nœuds (tranches, groupes, aux). Cf. docstring du module."""
    if "afv" in doc:
        a = doc["afv"]
        if not isinstance(a, dict):
            _err(errs, "bad_afv", "afv", "objet attendu")
        else:
            _check_params(_afv_specs(library, AFV_DOC_FIELDS),
                          {k: v for k, v in a.items() if k != "tally" and k not in AFV_RETIRED_DOC}, "afv", errs)
            if "tally" in a and not afv_tally_ok(a["tally"]):
                _err(errs, "bad_afv_tally", "afv.tally", "\"mixer\" ou \"level:<uuid>\" attendu")
    for coll, items in (("strips", strips), ("buses", buses)):
        for n, o in enumerate(items):
            if "afv" not in o:
                continue
            p = "%s.%d.afv" % (coll, n)
            if coll == "buses" and o.get("kind") not in AFV_KINDS:
                _err(errs, "afv_not_allowed", p, "%s ne suit pas la vidéo (tranches, groupes et aux)", o.get("kind"))
                continue
            a = o["afv"]
            if not isinstance(a, dict):
                _err(errs, "bad_afv", p, "objet attendu")
                continue
            _check_params(_afv_specs(library, AFV_LIVE + AFV_LEGACY_NODE),
                          {k: v for k, v in a.items() if k not in ("sources", "tally", "follow")}, p, errs)
            fol = a.get("follow", [])
            if not isinstance(fol, list) or len(fol) > AFV_MAX_SOURCES:
                _err(errs, "bad_afv_follow", p + ".follow", "liste de %d références au plus attendue", AFV_MAX_SOURCES)
                fol = []
            for k, x in enumerate(fol):
                # "" = a project port not assigned when the project was reloaded (app/project_ports.materialize_params,
                # Z8 #220 2026-10-30): no source to follow, not a broken document — refusing it stopped the console
                if x == "":
                    continue
                if not (isinstance(x, str) and AFV_REF_RE.match(x)):
                    _err(errs, "bad_afv_follow", "%s.follow.%d" % (p, k), "référence de source vidéo attendue")
                elif x in fol[:k]:
                    _err(errs, "afv_follow_duplicate", "%s.follow.%d" % (p, k), "source vidéo %s en double", x)
            if "tally" in a and not afv_tally_ok(a["tally"]):
                _err(errs, "bad_afv_tally", p + ".tally", "\"\", \"mixer\" ou \"level:<uuid>\" attendu")
            src = a.get("sources", [])
            if not isinstance(src, list) or len(src) > AFV_MAX_SOURCES:
                _err(errs, "bad_afv", p + ".sources", "liste de %d sources au plus attendue", AFV_MAX_SOURCES)
                src = []
            seen_src = set()
            for k, x in enumerate(src):
                xp = "%s.sources.%d" % (p, k)
                if not (isinstance(x, dict) and set(x) == {"mixer", "input"} and isinstance(x["mixer"], str)
                        and 0 < len(x["mixer"]) <= 200 and isinstance(x["input"], int) and not isinstance(x["input"], bool)):
                    _err(errs, "bad_afv_source", xp, "{mixer: référence, input: 1..64} attendu")
                    continue
                e0 = len(errs)
                _check_value(library["fields"]["afv.input"], x["input"], xp + ".input", errs)
                if len(errs) > e0:
                    continue
                key = (x["mixer"], x["input"])
                if key in seen_src:
                    _err(errs, "afv_source_duplicate", xp, "source %s · %d en double", x["mixer"], x["input"])
                seen_src.add(key)
            if (a.get("on") is True or src or any(fol)) and \
                    not any(isinstance(e, dict) and e.get("kind") == "fader" for e in o.get("chain") or []):
                _err(errs, "afv_no_fader", p, "le suivi vidéo agit sur le fader : il en faut un")


def afv_transition(doc, node):
    """Transition EFFECTIVE d'un nœud : {in_delay_ms, in_ms, out_delay_ms, out_ms, shape, closed_db} — la sienne si
    `own`, sinon celle de la console (`afv.<champ>` du document). Un champ absent prend le défaut d'avant la
    transition réglable (300 ms, attentes 0, loi "classic", −∞) : un document d'avant donne le fondu d'avant."""
    a = node.get("afv") or {}
    src = a if a.get("own") else ((doc or {}).get("afv") or {})
    dflt = {"in_delay_ms": 0.0, "in_ms": 300.0, "out_delay_ms": 0.0, "out_ms": 300.0, "shape": "classic",
            "closed_db": -120.0}
    out = {k: src.get(k, dflt[k]) for k in AFV_TRANSITION}
    if out["shape"] not in AFV_SHAPES:
        out["shape"] = "classic"
    return out


def afv_curve(shape, t):
    """Loi de la courbe, position t ∈ [0, 1] → [0, 1] : "classic" t² (la loi d'avant le 2026-10-18), "linear" t,
    "power" sin(t·π/2) (puissance constante), "scurve" (1 − cos πt)/2. Miroir EXACT de audio_plan.c (OP_AFV_APPLY,
    mêmes opérations dans le même ordre : libm des deux côtés)."""
    if shape == "linear":
        return t
    if shape == "power":
        return math.sin(t * (math.pi / 2.0))
    if shape == "scurve":
        return 0.5 * (1.0 - math.cos(math.pi * t))
    return t * t


def afv_gain(node, t, doc=None):
    """Facteur linéaire de la couche AFV d'un nœud à la position `t` (0 = fermé, 1 = ouvert) : niveau fermé +
    (1 − niveau fermé) · courbe(t), exact aux deux bouts. UNE fonction pour le moteur, l'interface et les tests.
    `doc` : le document (transition de la console quand le nœud n'a pas la sienne)."""
    if t >= 1.0:
        return 1.0
    tr = afv_transition(doc, node)
    c = afv_closed_lin(tr["closed_db"])
    return c + (1.0 - c) * afv_curve(tr["shape"], t)


def afv_closed_lin(cdb):
    cdb = float(cdb)
    return 0.0 if cdb <= -120.0 else 10.0 ** (cdb / 20.0)


def afv_closed(node, doc=None):
    """Niveau fermé linéaire EFFECTIF d'un nœud AFV (0 sous −120 dB). Lu par le moteur pour la commande du noyau C
    (OP_AFV_APPLY recalcule `afv_gain` avec ce nombre) : UNE définition."""
    return afv_closed_lin(afv_transition(doc, node)["closed_db"])


def afv_target(doc, node):
    """Position visée (1.0 ouvert / 0.0 fermé) : fermée seulement si l'AFV général est en service, que le nœud
    suit (`on`), que l'orchestrateur ne l'a pas ouvert et qu'aucune surface ne la tient ouverte (`hold`)."""
    a = node.get("afv") or {}
    if not (doc.get("afv") or {}).get("enabled", True) or not a.get("on") or a.get("open") or a.get("hold"):
        return 1.0
    return 0.0


def afv_nodes(doc):
    """[(collection, nœud)] des tranches / groupes / aux qui portent un objet `afv`."""
    out = [("strips", s) for s in doc.get("strips", []) if isinstance(s, dict) and isinstance(s.get("afv"), dict)]
    out += [("buses", b) for b in doc.get("buses", []) if isinstance(b, dict) and b.get("kind") in AFV_KINDS
            and isinstance(b.get("afv"), dict)]
    return out


def validate(doc, library):
    """Valide un document ; retourne une liste d'erreurs {code, path, message} (vide = valide).

    Codes : bad_document, bad_block_samples, bad_read_margin, bad_gen, gen_not_allowed, bad_align_group, align_group_unknown, missing_id, bad_prefix, duplicate_id, bad_width,
    bad_input, width_channels, unknown_module, unknown_element_kind, element_not_allowed,
    unique_element, unknown_param, bad_param_type, bad_enum, param_out_of_range,
    bad_solo, solo_unknown, bad_external, listen_fallback_unknown, listen_fallback_kind, pfl_not_allowed,
    pfl_without_listen_bus, bad_talkback, talkback_channels, unknown_bus_kind, send_bus_unknown, send_target_kind, send_tap_unknown, out_tap_unknown, meter_tap_unknown, bad_direct_out, bad_insert,
    route_target_unknown, route_target_kind, route_to_not_allowed, matrix_source_unknown,
    matrix_source_kind, mixminus_has_chain, mixminus_bus_output, mixminus_out_without_send,
    mixminus_out_target_kind, bad_compensation, compensation_not_allowed, direct_not_allowed, zone_member_unknown, bad_short, bad_color, bad_label_levels,
    bad_output, output_channels, patch_channel, patch_duplicate, patch_source_unknown, expose_not_allowed,
    bad_input_port, input_src_unknown, assign_shape, mixminus_follow_kind, send_mirror_unknown,
    bad_vca, vca_unknown, vca_member_kind, vca_member_no_fader, vca_cycle, vca_too_deep, bad_input_mode,
    bad_key, key_src_unknown, key_required, bad_automix_group, automix_unknown, automix_member_kind, automix_member_no_fader
    bad_afv, afv_not_allowed, afv_no_fader, bad_afv_source, afv_source_duplicate, bad_afv_tally, bad_afv_follow, afv_follow_duplicate,
    input_bus_unknown, input_bus_kind, internal_loop
    (poids `automix_weight` : bad_param_type / param_out_of_range).
    (entrée B : mêmes codes que l'entrée A, chemin `.input_b` ; input_active : bad_enum)
    Sans tranche de retour, la topologie INTERNE est acyclique par les règles de genre. Une tranche dont la source
    est un bus (2026-10-17) peut fermer une boucle INTERNE : cherchée sur le graphe du signal (signal_loops, code
    internal_loop), en dernier, quand le reste du document est valide. Une boucle EXTERNE (une sortie publiée
    recâblée sur une prise de la même console) échappe au document seul : même fonction, code external_loop,
    appelée par le runtime qui connaît les noms des flux publiés."""
    errs = []
    if not isinstance(doc, dict) or not isinstance(doc.get("strips", []), list) \
            or not isinstance(doc.get("buses", []), list) or not isinstance(doc.get("zones", []), list):
        _err(errs, "bad_document", "", "document {strips[], buses[], zones[]} attendu")
        return errs
    cons = library["console"]["block_samples"]
    bs = doc.get("block_samples", cons["default"])
    if not (isinstance(bs, int) and not isinstance(bs, bool) and cons["min"] <= bs <= cons["max"]):
        _err(errs, "bad_block_samples", "block_samples", "entier dans [%d, %d] attendu", cons["min"], cons["max"])
    if "read_margin_samples" in doc:                   # marge de lecture propre à la console (absent = défaut)
        rm, (rlo, rhi) = doc["read_margin_samples"], library["console"].get("read_margin_range", [0, 4800])
        if not (isinstance(rm, int) and not isinstance(rm, bool) and rlo <= rm <= rhi):
            _err(errs, "bad_read_margin", "read_margin_samples", "entier dans [%d, %d] attendu", rlo, rhi)

    seen = set()
    strips = [s for s in doc.get("strips", []) if isinstance(s, dict)]
    buses = [b for b in doc.get("buses", []) if isinstance(b, dict)]
    bus_kind = {b.get("id"): b.get("kind") for b in buses}
    has_listen = LISTEN in bus_kind.values()
    solo_ids = {s.get("id") for s in strips} | {b.get("id") for b in buses if b.get("kind") in PFL_KINDS}

    align_ids = set()               # groupes de calage (cf. latency_plan)
    ag = doc.get("align_groups")
    if ag is not None:
        if not isinstance(ag, list) or not ag:
            _err(errs, "bad_align_group", "align_groups", "liste d'au moins un groupe attendue")
        else:
            for n, g in enumerate(ag):
                gp = "align_groups.%d" % n
                if not isinstance(g, dict):
                    _err(errs, "bad_align_group", gp, "objet {id, label} attendu")
                    continue
                _check_id(g.get("id"), PREFIX_ALIGN, gp, errs, seen)
                if not isinstance(g.get("label", ""), str):
                    _err(errs, "bad_align_group", gp + ".label", "texte attendu")
                rd = g.get("read_delay_samples", 0)
                if isinstance(rd, bool) or not isinstance(rd, int) or not 0 <= rd <= READ_DELAY_MAX:
                    _err(errs, "bad_align_group", gp + ".read_delay_samples", "entier dans [0, %d] attendu", READ_DELAY_MAX)
                if g.get("mode", ALIGN_ALIGNED) not in ALIGN_MODES:
                    _err(errs, "bad_align_group", gp + ".mode", "%s attendu", " | ".join(ALIGN_MODES))
                align_ids.add(g.get("id"))
    else:
        align_ids.add(DEFAULT_ALIGN)

    # 1re passe : buses (ids + genre), pour que les références de tranches se résolvent
    for n, b in enumerate(buses):
        p = "buses.%d" % n
        _check_id(b.get("id"), PREFIX_BUS, p, errs, seen)
        _check_short(b, p, errs)
        _check_color(b, p, errs)
        kind = b.get("kind")
        if kind not in BUS_KINDS:
            _err(errs, "unknown_bus_kind", p + ".kind", "kind inconnu : %r", kind)
            continue
        if b.get("width", 1) not in (1, 2) or isinstance(b.get("width"), bool):
            _err(errs, "bad_width", p + ".width", "1 ou 2 attendu")
        if kind == "mixminus":
            fw = b.get("follow")
            if fw not in (None, "") and bus_kind.get(fw) not in FOLLOW_KINDS:
                _err(errs, "mixminus_follow_kind", p + ".follow", "un N-1 suit un master, un groupe ou un aux")
            if _chain_items(b):
                _err(errs, "mixminus_has_chain", p + ".chain", "le N-1 est une somme propre, sans chaîne")
            if b.get("output"):
                _err(errs, "mixminus_bus_output", p + ".output",
                     "les sorties N-1 sont par tranche (mixminus_out)")
        else:
            _check_chain(_chain_items(b), p + ".chain", "bus", library, errs, seen)
            _check_compensation(b, kind in ("aux", "group", LISTEN), p, errs, kind in DIRECT_KINDS)
        if "gen" in b:
            if kind not in GEN_KINDS:
                _err(errs, "gen_not_allowed", p + ".gen", "%s ne porte pas de générateur", kind)
            else:
                _check_gen(b["gen"], p, library, errs)
        if b.get("expose") and kind not in EXPOSE_KINDS:
            _err(errs, "expose_not_allowed", p + ".expose", "seuls un master ou l'écoute ont leur propre flux")
        if kind == LISTEN:
            _check_params({k: library["fields"]["listen." + k] for k in LISTEN_FIELDS},
                          {k: b[k] for k in LISTEN_FIELDS if k in b}, p, errs)
            if "mode" in b:
                _check_params({"mode": library["fields"]["listen_mode"]}, {"mode": b["mode"]}, p, errs)
            so = b.get("solo", {})
            if not isinstance(so, dict) or not all(isinstance(v, bool) for v in so.values()):
                _err(errs, "bad_solo", p + ".solo", "{id: bool} attendu")
            else:
                for nid in so:
                    if nid not in solo_ids:
                        _err(errs, "solo_unknown", "%s.solo.%s" % (p, nid), "%r n'est ni une tranche ni un bus à PFL", nid)
            exts = b.get("externals", [])
            ext_ids = set()
            if not isinstance(exts, list):
                _err(errs, "bad_external", p + ".externals", "liste attendue")
                exts = []
            for k, x in enumerate(exts):
                xp = "%s.externals.%d" % (p, k)
                if not isinstance(x, dict) or not isinstance(x.get("label", ""), str):
                    _err(errs, "bad_external", xp, "{id, label, input} attendu")
                    continue
                _check_id(x.get("id"), PREFIX_ELEMENT, xp, errs, seen)
                ext_ids.add(x.get("id"))
                xi = x.get("input", {})
                if not isinstance(xi, dict) or xi.get("kind", "flow") != "flow":
                    _err(errs, "bad_external", xp + ".input", "entrée de type flux attendue")
                else:
                    _check_input(xi, b.get("width", 1), xp + ".input", library, errs)
            fb = b.get("fallback", "")
            if fb not in ("", None) and fb not in ext_ids:
                if fb not in bus_kind:
                    _err(errs, "listen_fallback_unknown", p + ".fallback", "bus %r inconnu", fb)
                elif bus_kind[fb] in ("mixminus", LISTEN):
                    _err(errs, "listen_fallback_kind", p + ".fallback",
                         "le repli de l'écoute est un master, groupe, aux ou matrice")
        if "pfl" in b:
            if kind not in PFL_KINDS:
                _err(errs, "pfl_not_allowed", p + ".pfl", "%s n'a pas de PFL", kind)
            else:
                _check_params({"pfl": library["fields"]["pfl"]}, {"pfl": b["pfl"]}, p, errs)
                if b["pfl"] is True and not has_listen:
                    _err(errs, "pfl_without_listen_bus", p + ".pfl", "PFL sans bus d'écoute")
        if kind == "group":
            for m, t in enumerate(b.get("route_to", [])):
                if t not in bus_kind:
                    _err(errs, "route_target_unknown", "%s.route_to.%d" % (p, m), "bus %r inconnu", t)
                elif bus_kind[t] != "master":
                    _err(errs, "route_target_kind", "%s.route_to.%d" % (p, m), "un groupe route vers des masters")
        elif b.get("route_to"):
            _err(errs, "route_to_not_allowed", p + ".route_to", "%s n'a pas de route_to", kind)
        if kind == "matrix":
            for m, s in enumerate(b.get("sources", [])):
                sp = "%s.sources.%d" % (p, m)
                src = s.get("bus") if isinstance(s, dict) else None
                if src not in bus_kind:
                    _err(errs, "matrix_source_unknown", sp, "bus %r inconnu", src)
                elif bus_kind[src] not in MATRIX_SOURCES:
                    _err(errs, "matrix_source_kind", sp, "une matrice se nourrit de master|group|aux")
                _check_params({"level_db": library["fields"]["matrix_source.level_db"],
                               "on": library["fields"]["matrix_source.on"], "bus": {"type": "str"}},
                              {k: v for k, v in (s or {}).items() if k != "bus"} if isinstance(s, dict) else {},
                              sp, errs)
        elif b.get("sources"):
            _err(errs, "matrix_source_kind", p + ".sources", "seule une matrice a des sources")

    # 2e passe : tranches
    for n, s in enumerate(strips):
        p = "strips.%d" % n
        _check_id(s.get("id"), PREFIX_STRIP, p, errs, seen)
        _check_short(s, p, errs)
        _check_color(s, p, errs)
        w = s.get("width", 1)
        if w not in (1, 2) or isinstance(w, bool):
            _err(errs, "bad_width", p + ".width", "1 ou 2 attendu")
        _check_input(s.get("input", {}), w, p + ".input", library, errs, bus_kind)
        if "input_b" in s:
            _check_input(s["input_b"], w, p + ".input_b", library, errs, bus_kind)
        if "input_active" in s:
            _check_params({"input_active": library["fields"]["input_active"]}, {"input_active": s["input_active"]}, p, errs)
        if "pfl" in s:
            _check_params({"pfl": library["fields"]["pfl"]}, {"pfl": s["pfl"]}, p, errs)
            if s["pfl"] is True and not has_listen:
                _err(errs, "pfl_without_listen_bus", p + ".pfl", "PFL sans bus d'écoute")
        chain = _chain_items(s)
        _check_chain(chain, p + ".chain", "strip", library, errs, seen)
        for k, e in enumerate(chain):
            if not isinstance(e, dict) or e.get("kind") != INSERT:
                continue
            ip = "%s.chain.%d" % (p, k)
            if not isinstance(e.get("label", ""), str):
                _err(errs, "bad_insert", ip + ".label", "texte attendu")
            r = e.get("return", {"kind": "flow", "flow": "", "channels": []})
            if not isinstance(r, dict) or r.get("kind", "flow") != "flow":
                _err(errs, "bad_insert", ip + ".return", "retour {kind:flow, src, channels} attendu")
            elif r.get("flow") or r.get("channels"):
                _check_input(r, width_before(s, e.get("id")), ip + ".return", library, errs)
        taps = {e.get("id") for e in chain if isinstance(e, dict)} | {INPUT}
        sent_to = set()
        for m, x in enumerate(s.get("sends", [])):
            xp = "%s.sends.%d" % (p, m)
            _check_id(x.get("id"), PREFIX_SEND, xp, errs, seen)
            if x.get("after") not in taps:
                _err(errs, "send_tap_unknown", xp + ".after",
                     "%r n'est ni « input » ni un élément de cette tranche", x.get("after"))
            tgt = x.get("bus")
            if tgt not in bus_kind:
                _err(errs, "send_bus_unknown", xp + ".bus", "bus %r inconnu", tgt)
            elif bus_kind[tgt] not in SEND_TARGETS:
                _err(errs, "send_target_kind", xp + ".bus", "une tranche n'envoie pas vers %s", bus_kind[tgt])
            else:
                if bus_kind[tgt] in ASSIGN_KINDS and (tgt in sent_to or x.get("after") != strip_end(s)
                                                       or x.get("level_db", 0.0) != 0.0):
                    _err(errs, "assign_shape", xp, "vers %s : une affectation par bus, en fin de chaîne, à 0 dB",
                         bus_kind[tgt])
                sent_to.add(tgt)
            _check_params({"level_db": library["fields"]["send.level_db"], "on": library["fields"]["send.on"]},
                          {k: v for k, v in x.items() if k in ("level_db", "on")}, xp, errs)
            if x.get("mirror") is not None and not any(isinstance(y, dict) and y.get("id") == x["mirror"]
                                                       for y in s.get("sends", [])):
                _err(errs, "send_mirror_unknown", xp + ".mirror", "départ suivi %r absent de la tranche", x.get("mirror"))
        douts = s.get("direct_outs", [])
        if not isinstance(douts, list):
            _err(errs, "bad_direct_out", p + ".direct_outs", "liste attendue")
            douts = []
        for k, d in enumerate(douts):
            dp = "%s.direct_outs.%d" % (p, k)
            if not isinstance(d, dict):
                _err(errs, "bad_direct_out", dp, "objet attendu")
                continue
            _check_id(d.get("id"), PREFIX_DIRECT, dp, errs, seen)
            if not isinstance(d.get("label", ""), str):
                _err(errs, "bad_direct_out", dp + ".label", "texte attendu")
            if d.get("after") not in taps:
                _err(errs, "out_tap_unknown", dp + ".after", "point de prélèvement inconnu")
            _check_chain(_chain_items(d), dp + ".chain", "bus", library, errs, seen)
            _check_compensation(d, True, dp, errs)
        if "gen" in s:
            _check_gen(s["gen"], p, library, errs)
        if s.get("meter_after") is not None and s.get("meter_after") not in taps:
            _err(errs, "meter_tap_unknown", p + ".meter_after", "point de mesure inconnu")
        if "align" in s and s["align"] != FREE and s["align"] not in align_ids:
            _err(errs, "align_group_unknown", p + ".align", "%r n'est ni un groupe de calage ni « free »", s["align"])
        mo = s.get("mixminus_out")
        if mo:
            mp = p + ".mixminus_out"
            tgt = mo.get("bus")
            if bus_kind.get(tgt) != "mixminus":
                _err(errs, "mixminus_out_target_kind", mp + ".bus", "bus N-1 attendu")
            elif tgt not in sent_to:
                _err(errs, "mixminus_out_without_send", mp + ".bus",
                     "la tranche n'envoie pas vers %s", tgt)
            _check_chain(_chain_items(mo), mp + ".chain", "bus", library, errs, seen)
            _check_compensation(mo, True, mp, errs)
            if "talk" in mo:
                _check_params({"talk": library["fields"]["mixminus_out.talk"]}, {"talk": mo["talk"]}, mp, errs)

    ll = doc.get("label_levels")
    if ll is not None:
        if not isinstance(ll, dict) or set(ll) - {"long", "short"} or not all(
                v is None or (isinstance(v, int) and not isinstance(v, bool) and 2 <= v <= 9) for v in ll.values()):
            _err(errs, "bad_label_levels", "label_levels", "{long, short} : niveau 2 à 9 ou null")
        elif ll.get("long") is not None and ll.get("long") == ll.get("short"):
            _err(errs, "bad_label_levels", "label_levels", "nom long et nom court sur le même niveau")

    tb = doc.get("talkback")
    if tb is not None:
        _check_talkback(tb, library, errs)
    if "strip_meter" in doc:
        _check_params({"strip_meter": library["fields"]["strip_meter"]}, {"strip_meter": doc["strip_meter"]}, "", errs)
    if "listen_mode" in doc:
        _check_params({"listen_mode": library["fields"]["listen_mode"]}, {"listen_mode": doc["listen_mode"]}, "", errs)

    ports = set()
    for n, i in enumerate(doc.get("inputs", []) if isinstance(doc.get("inputs", []), list) else []):
        p = "inputs.%d" % n
        if not isinstance(i, dict) or not isinstance(i.get("flow", ""), str):
            _err(errs, "bad_input_port", p, "{id, label, flow} attendu")
            continue
        _check_id(i.get("id"), PREFIX_INPUT, p, errs, seen)
        _check_short(i, p, errs)
        ports.add(i.get("id"))
    for n, s in enumerate(strips):
        for k in ("input", "input_b"):
            src = (s.get(k) or {}).get("src", "")
            if src and src not in ports:
                _err(errs, "input_src_unknown", "strips.%d.%s.src" % (n, k), "prise %r inconnue", src)
        for k, e in enumerate(_chain_items(s) if isinstance(s, dict) else []):
            r = e.get("return") if isinstance(e, dict) else None
            src = r.get("src", "") if isinstance(r, dict) else ""
            if src and src not in ports:
                _err(errs, "input_src_unknown", "strips.%d.chain.%d.return.src" % (n, k), "prise %r inconnue", src)
    for n, b in enumerate(buses):
        for k, x in enumerate(b.get("externals") or [] if b.get("kind") == LISTEN else []):
            src = ((x or {}).get("input") or {}).get("src", "") if isinstance(x, dict) else ""
            if src and src not in ports:
                _err(errs, "input_src_unknown", "buses.%d.externals.%d.input.src" % (n, k), "prise %r inconnue", src)
    tbi = (doc.get("talkback") or {}).get("input") if isinstance(doc.get("talkback"), dict) else None
    if isinstance(tbi, dict) and tbi.get("src") and tbi["src"] not in ports:
        _err(errs, "input_src_unknown", "talkback.input.src", "prise %r inconnue", tbi["src"])
    if not isinstance(doc.get("outputs", []), list):
        _err(errs, "bad_output", "outputs", "liste attendue")
    else:
        _check_outputs(doc, errs, seen)

    vcas = doc.get("vcas", [])
    vca_ids = set()
    if not isinstance(vcas, list):
        _err(errs, "bad_vca", "vcas", "liste attendue")
        vcas = []
    for n, v in enumerate(vcas):
        p = "vcas.%d" % n
        if not isinstance(v, dict):
            _err(errs, "bad_vca", p, "objet attendu")
            continue
        _check_id(v.get("id"), PREFIX_VCA, p, errs, seen)
        vca_ids.add(v.get("id"))
        sub = []
        _check_params({"level_db": library["fields"]["vca.level_db"], "mute": library["fields"]["vca.mute"]},
                      {k: v[k] for k in ("level_db", "mute") if k in v}, p, sub)
        if sub:
            _err(errs, "bad_vca", p, "niveau ou mute invalide")
    parent = {}
    for n, v in enumerate(vcas):
        if not isinstance(v, dict):
            continue
        p = "vcas.%d.vcas" % n
        ps = _vca_list_errs(v, vca_ids, p, errs)
        if v.get("id") in ps:
            _err(errs, "vca_cycle", p, "la chaîne de VCA boucle")
            ps = [x for x in ps if x != v.get("id")]
        parent[v.get("id")] = ps
    for n, v in enumerate(vcas):
        if not isinstance(v, dict) or not parent.get(v.get("id")):
            continue
        depth = _vca_depth(parent, v.get("id"), ())
        if depth is None:
            _err(errs, "vca_cycle", "vcas.%d.vcas" % n, "la chaîne de VCA boucle")
        elif depth > VCA_MAX_DEPTH:
            _err(errs, "vca_too_deep", "vcas.%d.vcas" % n, "imbrication > %d niveaux", VCA_MAX_DEPTH)
    sig_ok = {s.get("id") for s in strips} | {b.get("id") for b in buses if b.get("kind") in KEY_SIGNAL_KINDS}
    for coll, items in (("strips", strips), ("buses", buses)):
        for n, o in enumerate(items):
            for k, e in enumerate(o.get("chain") or []):
                if isinstance(e, dict) and e.get("kind") == "module" and e.get("type") in KEY_REQUIRED:
                    kq = e.get("key")
                    if not isinstance(kq, dict) or kq.get("kind", "self") == "self":
                        _err(errs, "key_required", "%s.%d.chain.%d.key" % (coll, n, k),
                             "un ducker écoute une AUTRE source : tranche, bus ou prise (key signal | flow, jamais self)")
                        continue
                if not (isinstance(e, dict) and e.get("kind") == "module" and "key" in e):
                    continue
                kp, key = "%s.%d.chain.%d.key" % (coll, n, k), e.get("key")
                if e.get("type") not in KEY_MODULES or not isinstance(key, dict) or key.get("kind") not in KEY_KINDS:
                    _err(errs, "bad_key", kp, "key : self | signal | flow, sur un compresseur, un gate ou un ducker")
                elif key["kind"] == "signal" and (key.get("src") not in sig_ok or key.get("src") == o.get("id")):
                    _err(errs, "key_src_unknown", kp + ".src", "signal %r inconnu (tranche, groupe, master, aux, matrice)", key.get("src"))
                elif key["kind"] == "flow":
                    ch = key.get("channels")
                    if not isinstance(ch, list) or not 1 <= len(ch) <= 2 or not all(isinstance(c, int) and not isinstance(c, bool) and 0 <= c < 64 for c in ch):
                        _err(errs, "bad_key", kp + ".channels", "1 ou 2 canaux attendus")
                    elif key.get("src") and key["src"] not in ports:
                        _err(errs, "input_src_unknown", kp + ".src", "prise %r inconnue", key.get("src"))
    for n, s in enumerate(strips):
        im = s.get("input_mode", "normal")
        if im not in INPUT_MODES or (im != "normal" and s.get("width", 1) != 2):
            _err(errs, "bad_input_mode", "strips.%d.input_mode" % n, "mode %r : normal|swap|left|right|mono|ms, et sur une tranche stéréo", im)
    for coll, items in (("strips", strips), ("buses", buses)):
        for n, o in enumerate(items):
            p = "%s.%d.vcas" % (coll, n)
            if not vca_parents(o) and not ("vcas" in o and not isinstance(o.get("vcas"), list)):
                continue
            if coll == "buses" and o.get("kind") not in VCA_MEMBER_KINDS:
                _err(errs, "vca_member_kind", p, "seuls tranches, groupes et aux vont dans un VCA")
            elif _vca_list_errs(o, vca_ids, p, errs) and not any(
                    isinstance(e, dict) and e.get("kind") == "fader" for e in o.get("chain") or []):
                _err(errs, "vca_member_no_fader", p, "membre sans fader")

    _check_automix(doc, strips, buses, library, errs, seen)
    _check_afv(doc, strips, buses, library, errs)
    _check_scenes(doc, errs)

    for n, z in enumerate(doc.get("zones", [])):
        p = "zones.%d" % n
        _check_id(z.get("id"), PREFIX_ZONE, p, errs, seen)
        known = {s.get("id") for s in strips} | set(bus_kind) | vca_ids
        for m, mem in enumerate(z.get("members", [])):
            if mem not in known:
                _err(errs, "zone_member_unknown", "%s.members.%d" % (p, m), "membre %r inconnu", mem)
    if not errs:                         # boucles INTERNES (tranches de retour) : sur un document valide par ailleurs
        errs += signal_loops(doc)
    return errs


# ───────────────────────── boucles du signal : externe, puis interne (2026-10-17) ─────────────────────────
# Boucle INTERNE : sans tranche de retour, les règles de genre la rendent impossible ; une tranche dont la source est un
# bus (entrée {kind: "bus"}) ajoute l'arête bus -> tranche, et la même recherche de cycle la trouve (signal_loops,
# internal_loop). Boucle EXTERNE : `validate` ne voit que le document. Une sortie
# publiée (flux `{hostname}_{id}`) peut pourtant revenir sur une prise de la MÊME console par la page Câbles :
# le document ne connaît pas les noms de ses propres flux, c'est l'appelant (runtime, orchestrateur) qui les donne.
# Renvoyer une sortie sur sa propre entrée n'est PAS toujours une boucle (aux → tranche de retour qui va au master
# sans revenir dans cet aux : légitime). Il y a boucle seulement si le signal de la prise revient, à travers le
# routage, au flux qui l'alimente — directement ou par plusieurs allers-retours.
# Arêtes (prudentes) : prise → tranche (entrée A, entrée B, retour d'insert) ; tranche → bus par un départ EN
# MARCHE (`on` faux = pas de chemin ; le niveau ne compte pas : −∞ en marche est un chemin ; un miroir suit la
# marche du départ suivi) ; tranche → sortie directe / envoi d'insert ; tranche T → N-1 de S (T ≠ S, départ en
# marche vers ce bus N-1) ; groupe → master (route_to) ; bus → matrice (source en marche) ; tout ce qui peut passer
# en PFL → bus d'écoute (le PFL est un geste MOMENTANÉ que la validation ne revoit jamais : compté comme possible),
# repli et sources externes → écoute ; ordre (talkback, momentané lui aussi) → toutes les sorties N-1 ;
# signal → sortie par le patch ; sortie ou bus exposé → son flux. Un key (sidechain) ne transporte pas d'audio.

def out_flow_name(hostname, oid):
    """Nom de flux d'une sortie : `{hostname}_{id}` (l'UUID du flux en est dérivé : un id stable
    donne un flux stable). Ids composés (« s_x/d_y ») : `/` devient `_`. Même gabarit que le manifeste
    (wiring.produces : "{hostname}_{key_flat}")."""
    return "%s_%s" % (hostname, oid.replace("/", "_"))


def own_flows(doc, hostname):
    """{id de sortie ou de bus exposé: nom de flux} — les flux que cette console PUBLIE. Vide sans hostname."""
    if not hostname or not isinstance(doc, dict):
        return {}
    out = {}
    for o in doc.get("outputs") or []:
        if isinstance(o, dict) and isinstance(o.get("id"), str):
            out[o["id"]] = out_flow_name(hostname, o["id"])
    for b in doc.get("buses") or []:
        if isinstance(b, dict) and b.get("expose") and isinstance(b.get("id"), str):
            out[b["id"]] = out_flow_name(hostname, b["id"])
    return out


FLOW_NODE = "\0flow:"                     # préfixe des nœuds « flux » du graphe (jamais un id du document)


def signal_graph(doc):
    """{nœud: set(nœuds suivants)} — le chemin du signal dans la console, des prises (et des flux lus sans
    prise, nœud FLOW_NODE + nom) jusqu'aux sorties. Arêtes : cf. le commentaire de section."""
    g = {}

    def edge(a, b):
        if a and b:
            g.setdefault(a, set()).add(b)
    strips = [s for s in doc.get("strips") or [] if isinstance(s, dict) and isinstance(s.get("id"), str)]
    buses = {b["id"]: b for b in doc.get("buses") or [] if isinstance(b, dict) and isinstance(b.get("id"), str)}
    ports = {i["id"]: i for i in doc.get("inputs") or [] if isinstance(i, dict) and isinstance(i.get("id"), str)}
    for pid, p in ports.items():
        if isinstance(p.get("flow"), str) and p["flow"]:
            edge(FLOW_NODE + p["flow"], pid)

    def feed(inp, node):
        """Entrée lue sur une prise (`src`), sinon directement sur un flux (document d'avant les prises) ; entrée
        de tranche lue sur un BUS de la console (tranche de retour) : arête bus -> tranche."""
        if isinstance(inp, dict) and inp.get("kind") == "bus":
            if inp.get("bus") in buses:
                edge(inp["bus"], node)
            return
        if not isinstance(inp, dict) or inp.get("kind", "flow") != "flow":
            return
        if inp.get("src") in ports:
            edge(inp["src"], node)
        elif isinstance(inp.get("flow"), str) and inp["flow"]:
            edge(FLOW_NODE + inp["flow"], node)

    def running(s, x):
        if x.get("mirror") is not None:                 # miroir : marche / arrêt du départ suivi
            ref = next((y for y in s.get("sends") or [] if isinstance(y, dict) and y.get("id") == x["mirror"]), None)
            return ref is not None and ref.get("on", True) is not False
        return x.get("on", True) is not False
    mm_feeders = {}                                     # bus N-1 -> tranches qui y envoient (départ en marche)
    for s in strips:
        sid = s["id"]
        feed(s.get("input"), sid)
        feed(s.get("input_b"), sid)
        for e in strip_inserts(s):
            feed(e.get("return"), sid)
            edge(sid, "%s/%s" % (sid, e.get("id")))
        for x in s.get("sends") or []:
            if not isinstance(x, dict) or x.get("bus") not in buses or not running(s, x):
                continue
            if buses[x["bus"]].get("kind") == "mixminus":
                mm_feeders.setdefault(x["bus"], set()).add(sid)
            else:
                edge(sid, x["bus"])
        for d in s.get("direct_outs") or []:
            if isinstance(d, dict):
                edge(sid, "%s/%s" % (sid, d.get("id")))
    tb = doc.get("talkback") if isinstance(doc.get("talkback"), dict) else None
    if tb:
        feed(tb.get("input"), "talkback")
    for s in strips:
        mo = s.get("mixminus_out")
        if isinstance(mo, dict) and mo.get("bus") in buses:
            node = "%s/mixminus_out" % s["id"]
            for t in mm_feeders.get(mo["bus"], ()):
                if t != s["id"]:                        # le N-1 retire la contribution de la tranche elle-même
                    edge(t, node)
            if tb:
                edge("talkback", node)
    for bid, b in buses.items():
        kind = b.get("kind")
        if kind == "group":
            for t in b.get("route_to") or []:
                edge(bid, t)
        elif kind == "matrix":
            for x in b.get("sources") or []:
                if isinstance(x, dict) and x.get("bus") in buses and x.get("on", True) is not False:
                    edge(x["bus"], bid)
        elif kind == LISTEN:
            for s in strips:
                edge(s["id"], bid)
            for o in buses.values():
                if o.get("kind") in PFL_KINDS:
                    edge(o["id"], bid)
            if b.get("fallback") in buses:
                edge(b["fallback"], bid)
            for x in b.get("externals") or []:
                if isinstance(x, dict):
                    feed(x.get("input"), bid)
    for o in doc.get("outputs") or []:
        if isinstance(o, dict) and isinstance(o.get("id"), str):
            for x in o.get("patch") or []:
                if isinstance(x, dict) and isinstance(x.get("src"), str):
                    edge(x["src"], o["id"])
    return g


def _node_label(doc, node):
    """Libellé d'un nœud du graphe pour le message (libellé de l'exploitant, sinon l'id)."""
    def name(o, fallback):
        return (o.get("label") or o.get("id") or fallback) if isinstance(o, dict) else fallback
    by_id = {}
    for coll in ("strips", "buses", "inputs", "outputs"):
        for o in doc.get(coll) or []:
            if isinstance(o, dict) and isinstance(o.get("id"), str):
                by_id[o["id"]] = o
    if node in by_id:
        return name(by_id[node], node)
    if "/" in node:
        sid, sub = node.split("/", 1)
        s = by_id.get(sid, {})
        if sub == "mixminus_out":
            return "%s · %s" % (name(s, sid), name(by_id.get((s.get("mixminus_out") or {}).get("bus")), "N-1"))
        sub_o = next((d for d in list(s.get("direct_outs") or []) + strip_inserts(s)
                      if isinstance(d, dict) and d.get("id") == sub), None)
        return "%s · %s" % (name(s, sid), name(sub_o, sub))
    return node


def _shortest_cycle(g, start):
    """Plus court chemin de `start` à lui-même (largeur d'abord), [start, …, start] ; None sans cycle."""
    prev, todo = {start: None}, [start]
    while todo:
        nxt = []
        for n in todo:
            for m in sorted(g.get(n, ())):
                if m == start:
                    path = [n]
                    while prev[path[-1]] is not None:
                        path.append(prev[path[-1]])
                    return path[::-1] + [start]
                if m not in prev:
                    prev[m] = n
                    nxt.append(m)
        todo = nxt
    return None


def signal_loops(doc, own=None):
    """TOUTES les boucles du signal, sur UN graphe (signal_graph) — 2026-10-17.
      internal_loop : une tranche de RETOUR (entrée A ou B lue sur un bus de la console) dont le signal revient, par
                      départ en marche, affectation, route de groupe, source de matrice en marche, à ce bus — le
                      document seul suffit à la voir (validate l'appelle) ; path = l'entrée de la tranche ;
      external_loop : une sortie publiée qui revient sur une prise de la même console et se retrouve dans son propre
                      flux ; il faut les noms des flux publiés : `own` = {id de sortie ou de bus exposé: nom du flux}
                      (cf. own_flows), donné par le runtime ou l'orchestrateur ; path = la sortie.
    Deux codes, UN mécanisme (même graphe, même recherche de cycle, mêmes arêtes « en marche ») : le code dit qui
    peut la voir et où la défaire (la structure du document, ou la page Câbles). Chaque erreur : {code, path,
    message, params: [cycle en libellés], cycle: [ids]}. Un même cycle n'est rapporté qu'une fois. Fonction pure."""
    if not isinstance(doc, dict):
        return []
    g = signal_graph(doc)
    errs, seen = [], set()
    for n, s in enumerate(doc.get("strips") or []):
        if not isinstance(s, dict) or not bus_inputs(s):
            continue
        cyc = _shortest_cycle(g, s.get("id"))
        if cyc is None or frozenset(cyc) in seen:
            continue
        seen.add(frozenset(cyc))
        key = next((k for k, b in bus_inputs(s) if b in cyc), bus_inputs(s)[0][0])
        _err(errs, "internal_loop", "strips.%d.%s" % (n, key), "la tranche renvoie vers le bus qui l'alimente : %s",
             " → ".join(_node_label(doc, x) for x in cyc))
        errs[-1]["cycle"] = cyc
    if not own:
        return errs
    for oid, fname in own.items():                      # sortie -> son flux publié
        g.setdefault(oid, set()).add(FLOW_NODE + fname)
    where = {}
    for coll in ("outputs", "buses"):
        for k, o in enumerate(doc.get(coll) or []):
            if isinstance(o, dict) and isinstance(o.get("id"), str):
                where.setdefault(o["id"], "%s.%d" % (coll, k))
    for oid in own:
        cyc = _shortest_cycle(g, oid)
        if cyc is None:
            continue
        ids = [x for x in cyc if not x.startswith(FLOW_NODE)]
        if frozenset(ids) in seen:                      # le même cycle, vu depuis une autre de ses sorties
            continue
        seen.add(frozenset(ids))
        _err(errs, "external_loop", where.get(oid, ""), "la sortie revient sur elle-même : %s",
             " → ".join(_node_label(doc, x) for x in ids))
        errs[-1]["cycle"] = ids
    return errs


def external_loops(doc, own):
    """Boucles EXTERNES seules (cf. signal_loops, dont c'est le filtre) : une erreur `external_loop` par cycle, qui
    part de la sortie, passe par la prise (ou l'entrée) qui relit son flux et revient à elle. Liste vide : aucune
    boucle. `own` vide (hostname inconnu, document sans sortie) : rien n'est cherché."""
    if not isinstance(doc, dict) or not own:
        return []
    return [e for e in signal_loops(doc, own) if e["code"] == "external_loop"]


def bus_inputs(strip):
    """[(clé, id du bus)] des entrées (A, B) d'une tranche lues sur un BUS de la console : non vide = tranche de
    RETOUR. Les deux entrées comptent, l'active comme le secours (la bascule est à chaud)."""
    out = []
    for k in ("input", "input_b"):
        i = strip.get(k) if isinstance(strip, dict) else None
        if isinstance(i, dict) and i.get("kind") == "bus":
            out.append((k, i.get("bus")))
    return out


def _running(s, x):
    """Départ EN MARCHE (un miroir suit la marche du départ suivi) : seuls ceux-là font un chemin du signal."""
    if x.get("mirror") is not None:
        ref = next((y for y in s.get("sends") or [] if isinstance(y, dict) and y.get("id") == x["mirror"]), None)
        return ref is not None and ref.get("on", True) is not False
    return x.get("on", True) is not False


def compute_order(doc):
    """Ordre de calcul des BUS et des TRANCHES DE RETOUR, dans le bloc (2026-10-17). Les tranches ordinaires sont
    calculées d'abord (elles ne dépendent de rien) et l'écoute en dernier (elle lit tout) ; entre les deux, un TRI
    TOPOLOGIQUE des unités (bus hors écoute, tranches de retour), STABLE sur l'ordre des étages fixes
    (execution_order : groupes, masters, aux, N-1, matrices, puis les tranches de retour) — sans tranche de retour,
    c'est exactement l'ordre d'avant, au bit.
    Contraintes (a avant b) : bus source -> tranche de retour ; groupe -> master (route) ; tranche de retour -> bus
    où elle envoie, source de matrice -> matrice. Un départ ou une source EN MARCHE est obligatoire ; COUPÉ, il est
    posé s'il ne ferme pas de cycle, sinon il est « en retard » (`late`) : calculé après son bus, sa contribution
    (nulle tant qu'il est coupé) est perdue — et le rallumer à chaud est refusé (boucle, cf. Console._loop_guard).
    Retour {order: [("bus" | "strip", id)], late: {("send", sid, xid) | ("src", matrice, bus)}}.
    ValueError("internal_loop") si les contraintes obligatoires bouclent (validate l'a refusé avant)."""
    strips = [s for s in doc.get("strips") or [] if isinstance(s, dict)]
    buses = {b["id"]: b for b in doc.get("buses") or [] if isinstance(b, dict) and b.get("kind") != LISTEN}
    rets = [s for s in strips if bus_inputs(s)]
    stages = execution_order(doc)
    base = [("bus", b) for st in stages[1:4] for b in st if b in buses] + [("strip", s["id"]) for s in rets]
    idx = {u: n for n, u in enumerate(base)}
    succ = {u: set() for u in base}
    must, may = [], []                                  # (a, b, marque)
    for bid, b in buses.items():
        if b.get("kind") == "group":
            must += [(("bus", bid), ("bus", t), None) for t in b.get("route_to") or [] if t in buses]
        elif b.get("kind") == "matrix":
            for x in b.get("sources") or []:
                if isinstance(x, dict) and x.get("bus") in buses:
                    (must if x.get("on", True) is not False else may).append(
                        (("bus", x["bus"]), ("bus", bid), ("src", bid, x["bus"])))
    for s in rets:
        u = ("strip", s["id"])
        must += [(("bus", b), u, None) for _, b in bus_inputs(s) if b in buses]
        for x in s.get("sends") or []:
            if isinstance(x, dict) and x.get("bus") in buses:
                (must if _running(s, x) else may).append((u, ("bus", x["bus"]), ("send", s["id"], x.get("id"))))

    def reaches(a, b):
        todo, seen = [a], {a}
        while todo:
            n = todo.pop()
            if n == b:
                return True
            for m in succ[n]:
                if m not in seen:
                    seen.add(m)
                    todo.append(m)
        return False
    for a, b, _ in must:
        succ[a].add(b)
    late = set()
    for a, b, tag in may:
        if reaches(b, a):
            late.add(tag)
        else:
            succ[a].add(b)
    indeg = {u: 0 for u in base}
    for a in base:
        for b in succ[a]:
            indeg[b] += 1
    ready = sorted((idx[u], u) for u in base if indeg[u] == 0)
    order = []
    while ready:
        _, u = ready.pop(0)
        order.append(u)
        for v in succ[u]:
            indeg[v] -= 1
            if indeg[v] == 0:
                ready.append((idx[v], v))
        ready.sort()
    if len(order) != len(base):
        raise ValueError("internal_loop")
    return {"order": order, "late": late}


def _check_automix(doc, strips, buses, library, errs, seen):
    """Groupes de mixage automatique et appartenance des tranches (cf. docstring du module)."""
    groups = doc.get("automix_groups", [])
    ids = set()
    if not isinstance(groups, list):
        _err(errs, "bad_automix_group", "automix_groups", "liste attendue")
        groups = []
    specs = {f: library["fields"]["automix_group." + f] for f in AUTOMIX_FIELDS}
    for n, g in enumerate(groups):
        p = "automix_groups.%d" % n
        if not isinstance(g, dict):
            _err(errs, "bad_automix_group", p, "objet attendu")
            continue
        _check_id(g.get("id"), PREFIX_AUTOMIX, p, errs, seen)
        ids.add(g.get("id"))
        sub = []
        _check_params(specs, {k: g[k] for k in AUTOMIX_FIELDS if k in g}, p, sub)
        if sub or not isinstance(g.get("label", ""), str):
            _err(errs, "bad_automix_group", p, "réglages du groupe invalides")
    for n, s in enumerate(strips):
        p = "strips.%d" % n
        gid = s.get("automix")
        if gid in (None, ""):
            continue
        if gid not in ids:
            _err(errs, "automix_unknown", p + ".automix", "groupe de mixage automatique %r inconnu", gid)
        elif automix_tap(s.get("chain")) is None:
            _err(errs, "automix_member_no_fader", p + ".automix", "membre sans fader")
        if "automix_weight" in s:
            _check_value(library["fields"]["automix_weight"], s["automix_weight"], p + ".automix_weight", errs)
        if "automix_mode" in s:
            _check_value(library["fields"]["automix_mode"], s["automix_mode"], p + ".automix_mode", errs)
    for n, b in enumerate(buses):
        if b.get("automix") not in (None, ""):
            _err(errs, "automix_member_kind", "buses.%d.automix" % n, "seules les tranches vont dans un mixage automatique")


def automix_tap(chain):
    """Point du mixage automatique d'une tranche : l'élément `fader` ou `mute` qui vient en DERNIER dans la chaîne
    (le gain automatique s'applique juste après ; un bloc nul à ce point = micro coupé ou fermé, hors partage — le
    NIVEAU, lui, se mesure avant le fader, à `pfl_tap`). None sans fader (pas membre : automix_member_no_fader)."""
    items = [e for e in chain or [] if isinstance(e, dict)]
    if not any(e.get("kind") == "fader" for e in items):
        return None
    return [e.get("id") for e in items if e.get("kind") in ("mute", "fader")][-1]


# ───────────────────────── forme canonique ─────────────────────────

def _all_ids(doc):
    out = set()

    def walk(o):
        if isinstance(o, dict):
            v = o.get("id")
            if isinstance(v, str):
                out.add(v)
            for x in o.values():
                walk(x)
        elif isinstance(o, list):
            for x in o:
                walk(x)
    walk(doc)
    return out


def _fill(specs, params):
    params = dict(params) if isinstance(params, dict) else {}
    for k, spec in specs.items():
        if spec.get("type") == "group":
            params[k] = _fill(spec["params"], params.get(k))
        elif k not in params:
            params[k] = spec["default"]
    return params


# Paramètres RETIRÉS d'un module : effacés à la remise en forme, pour qu'un document écrit avant
# leur retrait reste valide (sinon « paramètre inconnu » et la console refuserait de démarrer).
RETIRED_PARAMS = {"filter": ("q",)}       # 0.4.26 : le filtre n'a plus de Q, sa pente fait la forme


def _canon_chain(chain, lib, taken):
    out = []
    for el in chain or []:
        el = dict(el)
        if not el.get("id"):
            el["id"] = new_id(PREFIX_MODULE if el.get("kind") == "module" else PREFIX_ELEMENT, taken)
        spec = (lib["modules"].get(el.get("type")) if el.get("kind") == "module"
                else lib["elements"].get(el.get("kind")))
        if spec:
            params = el.get("params")
            if el.get("kind") == "module" and isinstance(params, dict) and RETIRED_PARAMS.get(el.get("type")):
                params = {k: v for k, v in params.items() if k not in RETIRED_PARAMS[el["type"]]}
            el["params"] = _fill(spec["params"], params)
        out.append(el)
    return out


def _canon_gen(node, library):
    g = node.setdefault("gen", {})
    if isinstance(g, dict):                               # sinon : validate le dira (bad_gen)
        for k in GEN_FIELDS:
            g.setdefault(k, library["fields"]["gen." + k]["default"])


def strip_end(s):
    """Prise « fin de chaîne » d'une tranche : son dernier élément (après fader et pan), sinon l'entrée."""
    ch = [e for e in (s.get("chain") or []) if isinstance(e, dict) and e.get("id")]
    return ch[-1]["id"] if ch else INPUT


def _canon_assigns(s, bus_kinds):
    """Affectations (départs vers un groupe / master) : fin de chaîne, 0 dB, une par bus (la première
    garde son id ; elle est en marche si l'une des doublons l'était). Les autres départs passent tels quels."""
    end, out, seen = strip_end(s), [], {}
    for x in s["sends"]:
        if not isinstance(x, dict) or bus_kinds.get(x.get("bus")) not in ASSIGN_KINDS:
            out.append(x)
            continue
        prev = seen.get(x["bus"])
        if prev is not None:
            prev["on"] = bool(prev.get("on", True)) or bool(x.get("on", True))
            continue
        y = dict(x, after=end, level_db=0.0)
        seen[x["bus"]] = y
        out.append(y)
    return out


def canonicalize(doc, library):
    """Nouveau document : défauts de la bibliothèque, ids manquants attribués, ordre conservé.
    Idempotent : canonicalize(canonicalize(d)) == canonicalize(d). Les champs inconnus passent."""
    d = copy.deepcopy(doc)
    taken = _all_ids(d)
    c = library["console"]
    d.setdefault("version", 1)
    d.setdefault("block_samples", c["block_samples"]["default"])
    d.setdefault("strip_meter", library["fields"]["strip_meter"]["default"])
    if not d.get("align_groups"):                          # absent ou vide : le groupe par défaut
        d["align_groups"] = [{"id": DEFAULT_ALIGN, "label": ""}]
    if isinstance(d["align_groups"], list):                # sinon : validate le dira (bad_align_group)
        for g in d["align_groups"]:
            if isinstance(g, dict):
                g.setdefault("id", new_id(PREFIX_ALIGN, taken))
                g.setdefault("label", "")
    d.setdefault("zones", [])
    for z in d["zones"]:
        z.setdefault("id", new_id(PREFIX_ZONE, taken))
        z.setdefault("label", "")
        z.setdefault("members", [])
    for b in d.setdefault("buses", []):
        b.setdefault("id", new_id(PREFIX_BUS, taken))
        b.setdefault("label", "")
        b.setdefault("short", "")
        if b.get("color") == "":
            b["color"] = None
        b.setdefault("color", None)
        b.setdefault("width", 1)
        k = b.get("kind")
        if k != "mixminus":
            b["chain"] = _canon_chain(b.get("chain"), library, taken)
            b["output"] = True                    # tout bus a une sortie (groupes compris)
            # l'écoute est un contrôle : « minimale » par nature (jamais dans D, cf. latency_report)
            b.setdefault("compensation", "minimal" if k == LISTEN else "aligned")
        else:
            b.setdefault("chain", [])
        if k == LISTEN:
            b.setdefault("fallback", "")
            if isinstance(b.setdefault("externals", []), list):
                for x in b["externals"]:
                    if isinstance(x, dict):
                        x.setdefault("id", new_id(PREFIX_ELEMENT, taken))
                        x.setdefault("label", "")
                        xi = x.setdefault("input", {})
                        if isinstance(xi, dict):
                            xi.setdefault("kind", "flow")
                            xi.setdefault("src", "")
                            xi.setdefault("flow", "")
                            xi.setdefault("channels", list(range(b.get("width", 1))))
            for f in LISTEN_FIELDS:
                b.setdefault(f, library["fields"]["listen." + f]["default"])
            if isinstance(b.get("solo", {}), dict):            # sinon : validate le dira (bad_solo)
                b["solo"] = {k_: v for k_, v in b.get("solo", {}).items() if v is True}
        if k in GEN_KINDS:
            _canon_gen(b, library)
        if k == "group":
            b.setdefault("route_to", [])
        if k == "matrix":
            b["sources"] = [dict(s, level_db=s.get("level_db", 0.0), on=s.get("on", True)) for s in b.get("sources", [])]
    bus_kinds = {b.get("id"): b.get("kind") for b in d["buses"] if isinstance(b, dict)}
    gen = library["inputs"]["generator"]["fields"]
    renamed = {}                                 # ancien id de signal -> nouveau (patch des sorties)
    for s in d.setdefault("strips", []):
        s.setdefault("id", new_id(PREFIX_STRIP, taken))
        s.setdefault("label", "")
        s.setdefault("short", "")
        if s.get("color") == "":
            s["color"] = None
        s.setdefault("color", None)
        s.setdefault("width", 1)
        g0 = library["fields"].get("input.gain_db", {}).get("default", 0.0)

        def canon_input(raw, chans):
            inp = dict(raw or {})
            if "kind" not in inp:
                inp["kind"] = "flow"
            if inp["kind"] == "flow":
                inp.setdefault("flow", "")
                inp.setdefault("channels", list(chans))
            elif inp["kind"] == "generator":
                inp.setdefault("gen", gen["gen"]["default"])
                inp.setdefault("level_dbfs", gen["level_dbfs"]["default"])
            elif inp["kind"] == "bus":                 # tranche de retour : seul l'id du bus (ni prise ni canaux)
                inp.setdefault("bus", "")
            inp.setdefault("gain_db", g0)
            return inp
        s["input"] = canon_input(s.get("input"), [])
        a_ch = s["input"].get("channels") or list(range(s.get("width", 1)))
        s["input_b"] = canon_input(s.get("input_b"), a_ch)       # secours : mêmes canaux par défaut
        s.setdefault("input_active", library["fields"].get("input_active", {}).get("default", "a"))
        s.setdefault("pfl", False)
        s.setdefault("meter_after", None)
        _canon_gen(s, library)
        if s.get("align") is None:
            ag = d["align_groups"]
            s["align"] = ag[0].get("id") if isinstance(ag, list) and ag and isinstance(ag[0], dict) else DEFAULT_ALIGN
        s["chain"] = _canon_chain(s.get("chain"), library, taken)
        for e in strip_inserts(s):
            e.setdefault("label", "")
            r = dict(e.get("return") or {})
            r.setdefault("kind", "flow")
            r.setdefault("src", "")
            r.setdefault("flow", "")
            r.setdefault("channels", list(range(width_before(s, e["id"]))))
            e["return"] = r
        s["sends"] = [dict(x, id=x.get("id") or new_id(PREFIX_SEND, taken),
                           level_db=x.get("level_db", library["fields"]["send.level_db"]["default"]),
                           on=x.get("on", library["fields"]["send.on"]["default"]))
                      for x in s.get("sends", [])]
        s["sends"] = _canon_assigns(s, bus_kinds)
        if "direct_outs" not in s:              # document d'avant (2026-10-15) : une sortie au plus
            old = s.get("direct_out")
            s["direct_outs"] = [dict(old, id=old.get("id") or new_id(PREFIX_DIRECT, taken))] if old else []
            if old:
                renamed["%s/direct_out" % s["id"]] = "%s/%s" % (s["id"], s["direct_outs"][0]["id"])
        s.pop("direct_out", None)
        if isinstance(s["direct_outs"], list):   # sinon : validate le dira (bad_direct_out)
            douts = []
            for o in s["direct_outs"]:
                if isinstance(o, dict):
                    o = dict(o)
                    o.setdefault("id", new_id(PREFIX_DIRECT, taken))
                    o.setdefault("label", "")
                    o["chain"] = _canon_chain(o.get("chain"), library, taken)
                    o.setdefault("compensation", "aligned")
                douts.append(o)
            s["direct_outs"] = douts
        o = s.get("mixminus_out")
        if o:
            o = dict(o)
            o["chain"] = _canon_chain(o.get("chain"), library, taken)
            o.setdefault("compensation", "aligned")
            o.setdefault("talk", library["fields"]["mixminus_out.talk"]["default"])
            s["mixminus_out"] = o
        else:
            s["mixminus_out"] = None
    tb = d.get("talkback")
    if isinstance(tb, dict):                 # optionnel : absent reste absent (document d'avant l'ordre)
        f = library["fields"]
        inp = dict(tb.get("input") or {})
        inp.setdefault("kind", "flow")
        if inp["kind"] == "flow":
            inp.setdefault("flow", "")
            inp.setdefault("channels", [0])
        elif inp["kind"] == "web":
            inp.setdefault("channels", [0])
        tb["input"] = inp
        tb.setdefault("level_db", f["talkback.level_db"]["default"])
        tb.setdefault("dim_db", f["talkback.dim_db"]["default"])
    # Monitorings (2026-10-15) : l'ancienne forme (`pfl` sur les nœuds, `listen_mode` du document) va au PREMIER
    # bus d'écoute ; les nœuds ne portent plus `pfl` (le document vivant le recopie pour lecture, cf. live_mirror).
    listens = [b for b in d["buses"] if b.get("kind") == LISTEN]
    old_mode = d.pop("listen_mode", None)
    for n, b in enumerate(listens):
        b.setdefault("mode", old_mode if (n == 0 and old_mode is not None) else library["fields"]["listen_mode"]["default"])
    for node in d["strips"] + [b for b in d["buses"] if b.get("kind") in PFL_KINDS]:
        was = node.pop("pfl", None)
        if was is True and listens and isinstance(listens[0].get("solo"), dict):
            listens[0]["solo"][node["id"]] = True
    alive = {n.get("id") for n in d["strips"]} | {b.get("id") for b in d["buses"] if b.get("kind") in PFL_KINDS}
    for b in listens:                                      # PFL momentané : un nœud retiré est oublié
        if isinstance(b.get("solo"), dict):
            b["solo"] = {k: v for k, v in b["solo"].items() if k in alive}
    # Flux d'ENTRÉE (2026-10-15) : les prises. `flow` de chaque entrée = celui de sa prise (recopié) ; une
    # entrée qui porte un flux sans prise (document d'avant, ou écrit à la main) en reçoit une.
    flow_ins = [s[k] for s in d["strips"] for k in ("input", "input_b") if s[k].get("kind") == "flow"]
    flow_ins += [e["return"] for s in d["strips"] for e in strip_inserts(s)]
    for o in d["strips"] + d["buses"]:                     # key / sidechain lu sur une prise (grille de patch)
        for e in o.get("chain") or []:
            if isinstance(e, dict) and e.get("kind") == "module" and e.get("type") in KEY_MODULES:
                k = e.get("key") if e.get("type") in KEY_REQUIRED else e.setdefault("key", {"kind": "self"})
                if isinstance(k, dict) and k.get("kind") == "flow":
                    k.setdefault("src", ""); k.setdefault("flow", ""); k.setdefault("channels", [0])
                    flow_ins.append(k)
    if isinstance(d.get("talkback"), dict) and d["talkback"]["input"].get("kind") == "flow":
        flow_ins.append(d["talkback"]["input"])
    flow_ins += [x["input"] for b in d["buses"] if b.get("kind") == LISTEN and isinstance(b.get("externals"), list)
                 for x in b["externals"] if isinstance(x, dict) and isinstance(x.get("input"), dict)]
    ports = []
    for i in d.get("inputs") or []:
        i = dict(i)
        if not i.get("id"):
            i["id"] = new_id(PREFIX_INPUT, taken)
        i.setdefault("label", "")
        i.setdefault("short", "")
        i.setdefault("flow", "")
        ports.append(i)
    by_id = {i["id"]: i for i in ports}
    by_flow = {}
    for i in ports:
        if i["flow"]:
            by_flow.setdefault(i["flow"], i)
    for inp in flow_ins:
        src = inp.get("src", "")
        if src in by_id:
            inp["flow"] = by_id[src]["flow"]
        elif src:
            inp["flow"] = ""                         # prise inconnue : validate le dira (input_src_unknown)
        elif inp.get("flow"):
            f = inp["flow"]
            if f not in by_flow:
                by_flow[f] = {"id": new_id(PREFIX_INPUT, taken), "label": f, "short": "", "flow": f}
                ports.append(by_flow[f])
                by_id[by_flow[f]["id"]] = by_flow[f]
            inp["src"] = by_flow[f]["id"]
        else:
            inp["src"], inp["flow"] = "", ""
    d["inputs"] = ports
    # Flux de sortie (2026-10-15). Document d'AVANT (pas de clé `outputs`) : migré sans perte — masters et
    # écoute exposés (leur propre flux), tous les autres signaux rangés à la suite dans des flux de 8.
    if "outputs" not in d:
        for b in d["buses"]:
            b["expose"] = b.get("kind") in EXPOSE_KINDS
        rest = [(sid, w) for sid, w in signals(d).items()
                if sid not in {b["id"] for b in d["buses"] if b.get("expose")}]
        outs, cur = [], None
        for sid, w in rest:
            if cur is None or len(cur["patch"]) + w > OUT_CHANNELS:
                cur = {"id": new_id(PREFIX_OUTPUT, taken), "label": "Sortie %d" % (len(outs) + 1), "short": "",
                       "channels": OUT_CHANNELS, "patch": []}
                outs.append(cur)
            for c in range(w):
                cur["patch"].append({"ch": len(cur["patch"]), "src": sid, "c": c})
        d["outputs"] = outs
    else:
        for b in d["buses"]:
            b.setdefault("expose", False)
        outs = []
        for o in d["outputs"] or []:
            o = dict(o)
            o.setdefault("id", new_id(PREFIX_OUTPUT, taken))
            o.setdefault("label", "")
            o.setdefault("short", "")
            o.setdefault("channels", OUT_CHANNELS)
            o["patch"] = [dict(x, c=x.get("c", 0), **({"src": renamed[x["src"]]} if x.get("src") in renamed else {}))
                          for x in o.get("patch", []) if isinstance(x, dict)]
            outs.append(o)
        d["outputs"] = outs
    _canon_afv(d, library)
    _canon_follow(d, taken)
    # VCA multiples (18/10) : l'ancien champ unique `vca` devient la liste `vcas`, partout (migration idempotente)
    for o in [x for k in ("strips", "buses") for x in d.get(k) or []] + (d["vcas"] if isinstance(d.get("vcas"), list) else []):
        if isinstance(o, dict):
            _migrate_vca(o)
    if not isinstance(d.setdefault("vcas", []), list):
        return d                                   # validate le dira (bad_vca)
    for v in d["vcas"]:
        if isinstance(v, dict):
            v.setdefault("id", new_id(PREFIX_VCA, taken))
            v.setdefault("label", "")
            v.setdefault("short", "")
            v.setdefault("level_db", library["fields"]["vca.level_db"]["default"])
            v.setdefault("mute", library["fields"]["vca.mute"]["default"])
            v.setdefault("vcas", [])
    for s in d.get("strips", []):
        if isinstance(s, dict):
            s.setdefault("vcas", [])
            s.setdefault("mute_safe", False)           # Mute Safe : le mute d'un VCA ne coupe jamais cette tranche
            s.setdefault("input_mode", "normal")
            if s.get("width", 1) != 2 and s["input_mode"] in INPUT_MODES:
                s["input_mode"] = "normal"             # tranche passée en mono : le mode stéréo n'a plus de sens
    for b in d.get("buses", []):
        if isinstance(b, dict) and b.get("kind") in VCA_MEMBER_KINDS:
            b.setdefault("vcas", [])
    _canon_automix(d, library, taken)
    _canon_scenes(d, taken)
    return d


def scene_number(v):
    """Scene number: finite decimal in ]0, SCENE_NUMBER_MAX[, rounded to 3 decimals (1, 2, 2.5…); None if invalid."""
    if not _is_num(v) or not math.isfinite(float(v)) or not 0 < float(v) < SCENE_NUMBER_MAX:
        return None
    r = round(float(v), 3)
    return int(r) if r.is_integer() else r


def _canon_scenes(d, taken):
    """Scenes / safe: defaults, SOFT migration (a document without them gets empty ones), protections of removed
    elements dropped, unknown `scene_current` cleared. Malformed objects are left to validate."""
    nodes = {o.get("id") for k in ("strips", "buses", "vcas") for o in d.get(k) or [] if isinstance(o, dict)}
    df = d.setdefault("scene_defaults", {})
    if isinstance(df, dict):
        df.setdefault("fade_ms", 0)
        df.setdefault("switch_at", "end")
    if isinstance(d.setdefault("scenes", []), list):
        for sc in d["scenes"]:
            if not isinstance(sc, dict):
                continue
            sc.setdefault("id", new_id(PREFIX_SCENE, taken))
            sc.setdefault("name", "")
            sc.setdefault("fade_ms", 0)
            sc.setdefault("switch_at", "end")
            sc.setdefault("scope", None)
            for k in ("values", "sends", "labels"):
                sc.setdefault(k, {})
            n = scene_number(sc.get("number"))
            if n is not None:
                sc["number"] = n
        d["scenes"].sort(key=lambda x: x["number"] if isinstance(x, dict) and _is_num(x.get("number")) else 0)
    sf = d.setdefault("safe", {})
    if isinstance(sf, dict):
        for k in list(sf):
            if k not in nodes:
                del sf[k]
            elif isinstance(sf[k], list):
                sf[k] = [SAFE_ALL] if SAFE_ALL in sf[k] else [t for t in SAFE_TOOLS if t in sf[k]]
                if not sf[k]:
                    del sf[k]
    if d.get("scene_current") is not None and isinstance(d.get("scenes"), list) \
            and d["scene_current"] not in {x.get("id") for x in d["scenes"] if isinstance(x, dict)}:
        d["scene_current"] = None
    d.setdefault("scene_current", None)


def _is_int_in(v, lo, hi):
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


def _check_scenes(doc, errs):
    """Codes : bad_scene, scene_number_duplicate, bad_safe, bad_scene_defaults."""
    df = doc.get("scene_defaults", {})
    if not isinstance(df, dict) or not _is_int_in(df.get("fade_ms", 0), 0, SCENE_FADE_MAX_MS) \
            or df.get("switch_at", "end") not in SCENE_SWITCH_AT:
        _err(errs, "bad_scene_defaults", "scene_defaults", "{fade_ms 0..%d, switch_at end|start} attendu", SCENE_FADE_MAX_MS)
    sc = doc.get("scenes", [])
    if not isinstance(sc, list) or len(sc) > SCENE_MAX:
        _err(errs, "bad_scene", "scenes", "liste d'au plus %d scènes attendue", SCENE_MAX)
        sc = []
    numbers, ids = set(), set()
    for n, x in enumerate(sc):
        p = "scenes.%d" % n
        if not isinstance(x, dict):
            _err(errs, "bad_scene", p, "objet attendu")
            continue
        sid = x.get("id")
        if not (isinstance(sid, str) and sid.startswith(PREFIX_SCENE) and _ID_RE.match(sid[2:] or "-")) or sid in ids:
            _err(errs, "bad_scene", p + ".id", "id q_… unique attendu")
        ids.add(sid)
        num = scene_number(x.get("number"))
        if num is None:
            _err(errs, "bad_scene", p + ".number", "numéro décimal dans ]0, %d[ attendu", SCENE_NUMBER_MAX)
        elif num in numbers:
            _err(errs, "scene_number_duplicate", p + ".number", "numéro %s déjà pris", num)
        numbers.add(num)
        if not isinstance(x.get("name", ""), str) or len(x.get("name", "")) > SCENE_NAME_MAX:
            _err(errs, "bad_scene", p + ".name", "texte de %d caractères au plus attendu", SCENE_NAME_MAX)
        if not _is_int_in(x.get("fade_ms", 0), 0, SCENE_FADE_MAX_MS):
            _err(errs, "bad_scene", p + ".fade_ms", "entier dans [0, %d] attendu", SCENE_FADE_MAX_MS)
        if x.get("switch_at", "end") not in SCENE_SWITCH_AT:
            _err(errs, "bad_scene", p + ".switch_at", "end | start attendu")
        scope = x.get("scope")
        if scope is not None and not (isinstance(scope, list) and all(isinstance(i, str) for i in scope)):
            _err(errs, "bad_scene", p + ".scope", "null ou liste d'ids attendue")
        for k in ("values", "sends", "labels"):
            if not isinstance(x.get(k, {}), dict):
                _err(errs, "bad_scene", "%s.%s" % (p, k), "objet attendu")
    cur = doc.get("scene_current")
    if cur is not None and cur not in ids:
        _err(errs, "bad_scene", "scene_current", "scène %r inconnue", cur)
    sf = doc.get("safe", {})
    if not isinstance(sf, dict):
        _err(errs, "bad_safe", "safe", "objet {id: [outils]} attendu")
        return
    for k, v in sf.items():
        if not isinstance(v, list) or not v or any(t != SAFE_ALL and t not in SAFE_TOOLS for t in v):
            _err(errs, "bad_safe", "safe." + str(k), "liste d'outils (%s) ou [\"all\"] attendue", ", ".join(SAFE_TOOLS))


def carry_scenes(new, old):
    """`new` (document entrant d'une édition de structure) reprend scènes, protections, scène courante et réglages de
    scène de `old` (le document VIVANT) : ils ne s'écrivent que par leurs endpoints, jamais par une structure (une copie
    périmée de l'interface les aurait sinon défaits). Modifie et rend `new`."""
    for k in SCENE_FIELDS:
        if k in old:
            new[k] = copy.deepcopy(old[k])
        else:
            new.pop(k, None)
    return new


def _canon_automix(d, library, taken):
    """Groupes de mixage automatique : défauts posés ; `automix` (null) sur toute tranche, `automix_weight` et
    `automix_mode` sur les MEMBRES seulement (hors groupe, ils n'ont pas de sens : ni réglage, ni macro).
    LOI (`mode`, 0.4.141) : un groupe sans `mode` qui porte déjà `threshold_dbfs` a été canonicalisé avant 0.4.141 (la
    forme canonique pose toujours tous les champs) : il garde la loi d'origine ("gate"), ce que l'exploitant a réglé
    ne change pas de comportement à la mise à jour. Un groupe NEUF (sans ces champs) prend le défaut, "share"."""
    if not isinstance(d.setdefault("automix_groups", []), list):
        return                                     # validate le dira (bad_automix_group)
    for g in d["automix_groups"]:
        if isinstance(g, dict):
            g.setdefault("id", new_id(PREFIX_AUTOMIX, taken))
            g.setdefault("label", "")
            if "mode" not in g and "threshold_dbfs" in g:
                g["mode"] = AUTOMIX_LEGACY_MODE
            for f in AUTOMIX_FIELDS:
                g.setdefault(f, library["fields"]["automix_group." + f]["default"])
    for s in d.get("strips", []):
        if isinstance(s, dict):
            s.setdefault("automix", None)
            if s["automix"]:
                s.setdefault("automix_weight", library["fields"]["automix_weight"]["default"])
                s.setdefault("automix_mode", library["fields"]["automix_mode"]["default"])
def _canon_afv(d, library):
    """AFV : défauts du document et de chaque tranche / groupe / aux (forme fixe : un objet n'est jamais absent,
    pour que `on` se pilote à chaud sans édition de structure). Un objet malformé est laissé à validate.
    MIGRATION de la transition réglable (2026-10-18), idempotente : le document perd `follow_transition` ; un nœud
    d'AVANT (sans `own`, mais avec l'ancien `fade_ms` ou un champ de transition — `closed_db` existait déjà) garde
    son son : `fade_ms` devient in_ms = out_ms (attentes 0, loi "classic" sauf champ posé), et il ne prend SA
    transition (`own`) que si elle diffère de celle de la console — sinon il suit la console, au même son."""
    if isinstance(d.setdefault("afv", {}), dict):
        for k in AFV_RETIRED_DOC:
            d["afv"].pop(k, None)
        for k in AFV_DOC_FIELDS:
            d["afv"].setdefault(k, library["fields"]["afv." + k]["default"])
    dtr = afv_transition(d, {}) if isinstance(d.get("afv"), dict) else None
    nodes = [s for s in d.get("strips", []) if isinstance(s, dict)]
    nodes += [b for b in d.get("buses", []) if isinstance(b, dict) and b.get("kind") in AFV_KINDS]
    for o in nodes:
        a = o.setdefault("afv", {})
        if isinstance(a, dict):
            if "own" not in a and dtr is not None and any(k in a for k in AFV_LEGACY_NODE + AFV_TRANSITION):
                mine = {k: a.get(k, dtr[k]) for k in AFV_TRANSITION}
                f = a.get("fade_ms")
                if isinstance(f, (int, float)) and not isinstance(f, bool):
                    del a["fade_ms"]
                    mine["in_ms"] = mine["out_ms"] = float(f)
                a["own"] = any(mine[k] != dtr[k] for k in AFV_TRANSITION)
                for k in AFV_TRANSITION:
                    a.setdefault(k, mine[k])
                if not a["own"]:
                    a.update({k: dtr[k] for k in AFV_TRANSITION})
            for k in AFV_LIVE:
                a.setdefault(k, library["fields"]["afv." + k]["default"])
            a.setdefault("sources", [])
            a.setdefault("follow", [])


def vca_parents(o):
    """Les VCA d'un élément (tranche, bus, VCA), dans l'ordre : la liste `vcas` (18/10), sinon l'ANCIEN champ unique
    `vca` (lecture rétrocompatible : un document d'avant, une vue d'un conteneur plus ancien). Ids non vides, sans
    doublon ; une valeur mal formée ne donne rien (validate la signale)."""
    if not isinstance(o, dict):
        return []
    v = o.get("vcas")
    if not isinstance(v, list):
        old = o.get("vca")
        v = [old] if isinstance(old, str) else []
    out = []
    for x in v:
        if isinstance(x, str) and x and x not in out:
            out.append(x)
    return out


def _migrate_vca(o):
    """`vca` (un id ou None) → `vcas` ([id] ou []) ; idempotent. Si les deux existent, `vcas` gagne. Une liste bien
    formée est dédoublonnée ; une mal formée est laissée telle quelle (validate le dira)."""
    if "vca" in o:
        old = o.pop("vca")
        if not isinstance(o.get("vcas"), list):
            o["vcas"] = [old] if isinstance(old, str) and old else []
    if isinstance(o.get("vcas"), list) and all(isinstance(x, str) and x for x in o["vcas"]):
        o["vcas"] = vca_parents(o)


def _vca_list_errs(o, vca_ids, p, errs):
    """Contrôle la liste `vcas` d'un élément (ou l'ancien `vca`) → ses ids s'ils sont tous valides, sinon [] (erreur
    posée : bad_vca pour une forme fausse, vca_unknown par id inconnu)."""
    raw = o.get("vcas") if "vcas" in o else ([o.get("vca")] if o.get("vca") not in (None, "") else [])
    if not isinstance(raw, list) or not all(isinstance(x, str) and x for x in raw) or len(set(raw)) != len(raw):
        _err(errs, "bad_vca", p, "liste d'ids de VCA distincts attendue")
        return []
    bad = [x for x in raw if x not in vca_ids]
    for x in bad:
        _err(errs, "vca_unknown", p, "VCA %r inconnu", x)
    return [] if bad else list(raw)


def _vca_depth(parent, vid, path):
    """Plus long chemin (en VCA, `vid` compris) de `vid` vers ses ancêtres ; None si un cycle est rencontré."""
    if vid in path:
        return None
    best = 1
    for q in parent.get(vid) or []:
        d = _vca_depth(parent, q, path + (vid,))
        if d is None:
            return None
        best = max(best, 1 + d)
    return best


def vca_closure(doc, vids):
    """Les VCA `vids` et TOUS leurs ancêtres, chacun UNE fois (un ancêtre commun à deux chemins aussi), dans l'ordre
    de découverte en largeur — ordre FIXE : la somme en dB se fait toujours dans le même ordre. Inconnus ignorés,
    cycles bornés."""
    vm = {v.get("id"): v for v in doc.get("vcas", []) if isinstance(v, dict)}
    if isinstance(vids, str):
        vids = [vids]
    out, todo = [], [x for x in (vids or []) if isinstance(x, str)]
    while todo:
        vid = todo.pop(0)
        if vid in out or vid not in vm:
            continue
        out.append(vid)
        todo += vca_parents(vm[vid])
    return out


def vca_effect(doc, vids):
    """(somme des niveaux en dB de l'ensemble de `vids` et de leurs ancêtres — chacun une fois —, ou None si l'un est
    à −∞ ; coupé si l'UN d'eux l'est) — UNE seule fonction pour le moteur, l'interface (miroir JS vcaEffect) et les
    tests. `vids` : liste d'ids (ou un id, ou None : lecture rétrocompatible)."""
    vm = {v.get("id"): v for v in doc.get("vcas", []) if isinstance(v, dict)}
    total, muted = 0.0, False
    for vid in vca_closure(doc, vids):
        v = vm[vid]
        lv = float(v.get("level_db", 0.0))
        if lv <= -120.0:
            total = None
        elif total is not None:
            total += lv
        muted = muted or bool(v.get("mute"))
    return total, muted


def vca_members(doc, vid):
    """Membres DIRECTS et INDIRECTS (par un VCA enfant) de `vid` : [(collection, id)] des tranches et bus, dans
    l'ordre du document — la vue « spill » d'un VCA et le contrat des surfaces de contrôle."""
    kids, grew = {vid}, True
    vl = [v for v in doc.get("vcas", []) if isinstance(v, dict)]
    while grew:
        grew = False
        for v in vl:
            if v.get("id") not in kids and kids & set(vca_parents(v)):
                kids.add(v.get("id"))
                grew = True
    return [(coll, o.get("id")) for coll in ("strips", "buses") for o in doc.get(coll) or []
            if isinstance(o, dict) and kids & set(vca_parents(o))]


def _canon_follow(d, taken):
    """N-1 qui SUIVENT un bus (`follow`) : un départ miroir par tranche qui arrive à ce bus (cf. docstring)."""
    buses = {b.get("id"): b for b in d.get("buses", []) if isinstance(b, dict)}
    for mm in buses.values():
        if mm.get("kind") != "mixminus":
            continue
        f = mm.setdefault("follow", None) or None
        mid = mm.get("id")
        if not f or buses.get(f, {}).get("kind") not in FOLLOW_KINDS:
            for s in d.get("strips", []):              # N-1 manuel : plus de miroir
                for x in s.get("sends", []):
                    if isinstance(x, dict) and x.get("bus") == mid:
                        x.pop("mirror", None)
            continue
        via = {g for g, b in buses.items() if b.get("kind") == "group" and f in (b.get("route_to") or [])}
        for s in d.get("strips", []):
            sends = [x for x in s.get("sends", []) if isinstance(x, dict)]
            ref = (next((x for x in sends if x.get("bus") == f), None)
                   or next((x for x in sends if x.get("bus") in via), None))
            own = (s.get("mixminus_out") or {}).get("bus") == mid
            cur = next((x for x in sends if x.get("bus") == mid), None)
            if ref is None and not own:
                s["sends"] = [x for x in s.get("sends", []) if not (isinstance(x, dict) and x.get("bus") == mid)]
                continue
            new = dict(cur or {"id": new_id(PREFIX_SEND, taken), "bus": mid},
                       after=ref["after"] if ref else strip_end(s), level_db=ref.get("level_db", 0.0) if ref else 0.0,
                       on=bool(ref.get("on", True)) if ref else False, mirror=ref["id"] if ref else None)
            out, put = [], False
            for x in s.get("sends", []):
                if isinstance(x, dict) and x.get("bus") == mid:
                    if not put:
                        out.append(new)
                        put = True
                    continue
                out.append(x)
            if not put:
                out.append(new)
            s["sends"] = out


def pfl_tap(chain):
    """Point de prélèvement du PFL d'une tranche ou d'un bus : « after » = id de l'élément qui PRÉCÈDE
    le premier `mute` ou `fader` de la chaîne (INPUT s'il est en tête). Standard : le PFL est pris
    avant le fader ET ne dépend pas du mute — d'où « avant le premier des deux ». Un module placé
    entre le mute et le fader n'est donc pas entendu en PFL. Sans mute ni fader : fin de chaîne."""
    prev = INPUT
    for e in chain or []:
        if e.get("kind") in ("mute", "fader"):
            return prev
        prev = e.get("id")
    return prev


def afl_tap(chain):
    """Point de prélèvement de l'AFL : FIN de chaîne (après fader et pan = ce qui part vers le mix).
    Respecte le mute (contrairement au PFL). Chaîne vide : INPUT."""
    return chain[-1].get("id") if chain else INPUT


def meter_taps(strip, doc):
    """Points de mesure du VU-mètre d'une tranche : (fixe, pre, post). Placement propre (`meter_after`) :
    (tap, None, None). Sinon (None, pfl_tap, afl_tap) : le moteur mesure aux deux, l'affichage suit
    `strip_meter` (pre == post sans mute ni fader : le moteur ne mesure alors qu'une fois)."""
    t = strip.get("meter_after")
    if t is not None:
        return t, None, None
    return None, pfl_tap(strip.get("chain")), afl_tap(strip.get("chain"))


def strip_meter_tap(strip, doc):
    """Point de mesure EFFECTIF d'une tranche (placement propre, sinon le réglage général)."""
    fixed, pre, post = meter_taps(strip, doc)
    if fixed is not None:
        return fixed
    return pre if doc.get("strip_meter") == "pre" else post


def carry_momentary(new, old):
    """`new` (document entrant) reprend les états momentanés VIVANTS de `old` : sélections PFL (`solo`) de
    chaque bus d'écoute qui existe encore, pour les nœuds qui existent encore ; ORDRE (`talk`) ; dim / cut.
    Modifie `new`."""
    live_s = {s["id"]: s for s in old.get("strips", [])}
    live_b = {b["id"]: b for b in old.get("buses", [])}
    nodes = {s.get("id") for s in new.get("strips", [])} | {b.get("id") for b in new.get("buses", [])
                                                           if b.get("kind") in PFL_KINDS}
    for s in new.get("strips", []):
        o = live_s.get(s.get("id"))
        if o is None:
            continue
        if isinstance(s.get("mixminus_out"), dict) and (o.get("mixminus_out") or {}).get("talk") is True:
            s["mixminus_out"]["talk"] = True
        _carry_afv(s, o)
    for b in new.get("buses", []):
        o = live_b.get(b.get("id"))
        if o is not None and b.get("kind") in AFV_KINDS:
            _carry_afv(b, o)
        if b.get("kind") == LISTEN and o is not None and o.get("kind") == LISTEN:
            for f in LISTEN_MOMENTARY:           # dim / cut tenus survivent à une édition de structure
                if o.get(f) is True:
                    b[f] = True
            if isinstance(b.get("solo"), dict):  # un PFL tenu aussi
                b["solo"].update({k: True for k, v in (o.get("solo") or {}).items() if v is True and k in nodes})
    return new


def _carry_afv(new_node, old_node):
    """AFV : ouvert / fermé et durée du mouvement en cours, tels que l'orchestrateur les a posés."""
    na, oa = new_node.get("afv"), old_node.get("afv")
    if isinstance(na, dict) and isinstance(oa, dict):
        for f in AFV_MOMENTARY:
            if f in oa:
                na[f] = oa[f]


# états MOMENTANÉS : ne se persistent pas (un ORDRE ouvert ne doit pas revenir après un redémarrage)
def without_momentary(doc):
    """Copie du document où les sélections PFL (`solo` des bus d'écoute), `mixminus_out.talk`, `dim` / `cut`
    de l'écoute et l'AFV vivant (`afv.open`, `afv.ramp_ms`, `afv.hold`) sont ramenés à vide / faux / 0."""
    d = copy.deepcopy(doc)
    for _, o in afv_nodes(d):                   # AFV : l'orchestrateur repose `open` (resynchronisation périodique)
        for f in AFV_MOMENTARY:
            if f in o["afv"]:
                o["afv"][f] = 0.0 if f == "ramp_ms" else False
    for s in d.get("strips", []):
        s.pop("pfl", None)
        if isinstance(s.get("mixminus_out"), dict) and "talk" in s["mixminus_out"]:
            s["mixminus_out"]["talk"] = False
    for b in d.get("buses", []):
        if b.get("kind") in PFL_KINDS:
            b.pop("pfl", None)
        if b.get("kind") == LISTEN:
            for f in LISTEN_MOMENTARY:
                if f in b:
                    b[f] = False
            if "solo" in b:
                b["solo"] = {}
    return d


def live_mirror(doc):
    """Copie du document VIVANT où chaque tranche / bus à PFL porte aussi `pfl` = sa sélection dans le PREMIER
    bus d'écoute, et le document `listen_mode` = son mode : la forme d'avant, pour ce qui la lit encore (arbre
    des macros, conditions). Lecture seule : un document posté avec ces champs est simplement re-migré."""
    d = copy.deepcopy(doc)
    first = next((b for b in d.get("buses", []) if b.get("kind") == LISTEN), None)
    if first is None:
        return d
    so = first.get("solo") or {}
    for node in d.get("strips", []) + [b for b in d.get("buses", []) if b.get("kind") in PFL_KINDS]:
        node["pfl"] = bool(so.get(node.get("id")))
    d["listen_mode"] = first.get("mode", "pfl")
    return d


# ───────────────────────── ordre de calcul ─────────────────────────

def execution_order(doc):
    """Étages fixes : [[tranches], [groupes], [masters + aux + N-1], [matrices]] (ids, ordre du document),
    plus un 5e [écoute] seulement s'il y a un bus d'écoute."""
    def of(*kinds):
        return [b["id"] for k in kinds for b in doc.get("buses", []) if b.get("kind") == k]
    stages = [[s["id"] for s in doc.get("strips", [])], of("group"), of("master", "aux", "mixminus"), of("matrix")]
    if of(LISTEN):                           # l'écoute vient en dernier : elle lit tout ce qui précède
        stages.append(of(LISTEN))
    return stages


# ───────────────────────── latence ─────────────────────────

def read_margin(doc, library):
    """Marge de lecture M (échantillons) de CETTE console (2026-10-18) : `doc.read_margin_samples` si posé (entier
    dans console.read_margin_range de la bibliothèque — validate le vérifie), sinon le défaut de la bibliothèque.
    Le bloc [r0, r0+B) est lu à l'instant TAI de r0+B+M : M doit couvrir le retard d'écriture du producteur le plus
    lent (mesures du banc 2026-10-18 dans l'en-tête de `LATENCY_PRESETS`). Absent = le défaut, pour qu'une console
    suive un changement de défaut de la bibliothèque."""
    m = doc.get("read_margin_samples") if isinstance(doc, dict) else None
    if isinstance(m, int) and not isinstance(m, bool):
        lo, hi = library["console"].get("read_margin_range", [0, 4800])
        if lo <= m <= hi:
            return m
    return library["console"]["read_margin_samples"]


def module_latency_samples(el, library, sample_rate=48000, block_samples=None, margin_samples=None):
    """Latence (échantillons) d'un élément de chaîne, selon la règle de la bibliothèque. Insert : bloc +
    marge de lecture (l'envoi part avec le bloc, le retour se lit au même index que les entrées) + latence
    déclarée du traitement externe."""
    if el.get("kind") == "module":
        spec = library["modules"].get(el.get("type"))
    else:
        spec = library["elements"].get(el.get("kind"))
    rule = (spec or {}).get("latency", {"kind": "none"})
    # `only_if` (2026-11-07) : latence COMPENSÉE seulement si ce paramètre booléen est vrai — le module Retard est un
    # EFFET (il décale sa tranche, rien d'autre) sauf « compensé » demandé ; cf. effect_delay_samples
    oi = rule.get("only_if")
    if oi and not (el.get("params") or {}).get(oi, ((spec or {}).get("params") or {}).get(oi, {}).get("default", False)):
        return 0
    if rule["kind"] == "insert":
        B = block_samples or library["console"]["block_samples"]["default"]
        M = library["console"]["read_margin_samples"] if margin_samples is None else margin_samples
        ms = (el.get("params") or {}).get(rule["param"], spec["params"][rule["param"]]["default"])
        return B + M + int(round(ms * sample_rate / 1000.0))
    if rule["kind"] == "param_samples":                 # plugin tiers : latence déclarée / mesurée, en échantillons
        return int((el.get("params") or {}).get(rule["param"], spec["params"][rule["param"]]["default"]))
    if rule["kind"] == "param_ms":                     # + extra_samples : retard fixe propre au module (limiteur TP)
        spec_p = spec["params"][rule["param"]]
        ms = (el.get("params") or {}).get(rule["param"], spec_p["default"])
        return int(round(ms * sample_rate / 1000.0)) + int(rule.get("extra_samples", 0))
    return 0


def effect_delay_samples(el, library, sample_rate=48000):
    """Retard VOULU d'un module Retard non compensé (échantillons ; 0 sinon) : il décale sa tranche par effet, sans
    entrer dans le calage — affiché à part dans l'onglet Latences (décision produit, 2026-11-07, console #220 de la
    Z8 : 100 ms posés sur une tranche d'ambiance, contournés, retardaient TOUTE la console par le calage)."""
    if el.get("kind") != "module" or el.get("type") != "delay":
        return 0
    p = el.get("params") or {}
    if p.get("compensated") or p.get("bypass"):
        return 0
    return int(round(float(p.get("ms", 0.0)) * sample_rate / 1000.0))


def _upto(chain, after):
    """Éléments de `chain` jusqu'à l'élément `after` compris ([] pour INPUT)."""
    out = []
    if after == INPUT:
        return out
    for e in chain or []:
        out.append(e)
        if e.get("id") == after:
            break
    return out


def align_key(strip, doc):
    """Groupe de calage d'une tranche : id du groupe, ou « free:<sid> » (Libre = un groupe à elle seule).
    Sans `align` : le premier groupe du document (le défaut, « Principal »)."""
    a = strip.get("align")
    if a == FREE:
        return "free:" + strip.get("id", "")
    if a is None:
        gs = doc.get("align_groups") or []
        return gs[0].get("id", DEFAULT_ALIGN) if gs and isinstance(gs[0], dict) else DEFAULT_ALIGN
    return a


READ_DELAY_MAX = 9600              # délai de lecture d'un groupe de calage : 200 ms au plus (2026-10-28)
ALIGN_ALIGNED, ALIGN_FOLLOW = "aligned", "follow"   # mode d'un groupe de calage : calé (défaut) / au fil de l'eau
ALIGN_MODES = (ALIGN_ALIGNED, ALIGN_FOLLOW)


def group_follows(doc, group):
    """Le groupe de calage `group` est-il « au fil de l'eau » ? (« free:<sid> » : non, Libre est calé.)"""
    for g in doc.get("align_groups") or []:
        if isinstance(g, dict) and g.get("id") == group:
            return g.get("mode") == ALIGN_FOLLOW
    return False


def group_read_delay(doc, group):
    """Délai de lecture (échantillons) du groupe de calage `group` (id, ou « free:<sid> » = 0). Valeur hors bornes
    (document non validé) : 0 plutôt qu'une lecture fausse. Groupe « au fil de l'eau » : 0 — son délai est automatique,
    variable, tenu par le fil audio, jamais dans le plan ni dans la latence publiée."""
    for g in doc.get("align_groups") or []:
        if isinstance(g, dict) and g.get("id") == group:
            if g.get("mode") == ALIGN_FOLLOW:
                return 0
            v = g.get("read_delay_samples", 0)
            return v if isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= READ_DELAY_MAX else 0
    return 0


def _plus_read_delay(lat, doc):
    """{G: n} + délai de lecture de chaque groupe G (latence d'une sortie vue de la SOURCE)."""
    return {G: v + group_read_delay(doc, G) for G, v in lat.items()}


def latency_plan(doc, library, sample_rate=48000, block_samples=None, read_margin_samples=None):
    """Latences de la console, PAR GROUPE DE CALAGE (2026-10-15). Source UNIQUE : le moteur aligne avec ce
    plan, `latency_report` le résume — ils ne peuvent plus diverger.

    Groupes de calage : chaque tranche appartient à un groupe (`align`) ; on garde la phase DANS un
    groupe (les micros d'un même plateau), on n'ajoute aucun retard ENTRE groupes (une source externe
    indépendante ne paie pas l'insert d'un micro du plateau). Un seul groupe = la règle d'avant, à
    l'échantillon près.

    Chemin d'une tranche : somme des latences de module jusqu'au point de prélèvement (inclus). Puis :
      bus d'UN seul groupe : comme avant — max des entrées (les chemins plus courts retardés pour
        s'aligner), + latence de sa chaîne ;
      bus de PLUSIEURS groupes : le groupe G y est à O_G + Y(bus), avec O_G = prélèvement le plus tardif
        du groupe (départs et sorties directes de ses tranches) et Y commun à tous les groupes du bus
        (= le plus grand dépassement d'une entrée sur son O_G). Les écarts entre groupes sont donc les
        MÊMES dans tout bus multi-groupe : une route groupe → master, une sortie, n'ont qu'UN retard
        à poser pour tous les groupes qu'elles portent.
    Sorties, avec B = bloc, M = marge de lecture, Z = max sur les sorties alignées et leurs groupes de
    (chemin − O_G) :
      sortie alignée  : groupe G à D_G = B + M + O_G + Z (retard de sortie : O_G + Z − chemin, le même
                        pour tous ses groupes)
      sortie minimale : groupe G à B + M + chemin_G
    Bus d'écoute : un bus comme les autres (ses entrées : PFL/AFL des tranches et des bus, repli),
    toujours minimal. Bypass d'un module : sans effet (le sec traverse la même ligne à retard).
    Tranche de RETOUR (entrée lue sur un bus, 2026-10-17) : elle HÉRITE des groupes et de la latence de son bus
    (bus_out : ses tranches, puis sa chaîne) — `strip_in` ; ses départs, sorties et prises PFL partent de là, puis
    de sa propre chaîne (la reverb). Son `align` est sans effet. Deux entrées (A, B) : la latence commune est la
    plus grande, l'autre est retardée d'autant à l'entrée (`input_pad`) ; une entrée de flux ou un générateur est à 0.
    Calculée DANS le bloc, après son bus (compute_order) : aucun bloc de latence ajouté. Un départ « en retard »
    (coupé, qui fermerait une boucle) ne compte pas.

    Bus « direct » (aux, écoute ; 2026-10-18) : AUCUN calage à l'entrée — chaque source y arrive avec la latence de
    son propre chemin (le moteur ne pose pas de retard d'alignement), rien en sortie. Le bus n'a donc plus UNE
    latence : sa sortie liste ses `sources` [{id, via, latency {G: n}}] et sa `latency` par groupe est celle de la
    source la plus lente. Pour l'aval (tranche de retour qui le relit), bus_in / bus_out restent la valeur nominale
    d'avant (la plus tardive) : rien ne change hors du bus. `warnings` : une même tranche qui atteint un bus direct
    par deux chemins de latences différentes (filtre en peigne) — code dual_path.

    Retour : {B, M, group_of {sid: G}, O {G: n}, Z, bus_in {bid: {G: n}}, bus_out {bid: {G: n}},
              strip_in {sid: {G: n}}, input_pad {sid: {"input" | "input_b": n}}, order, late, direct [bid],
              outputs {oid: {mode, paths {G: n}, pad, latency {G: n}, sources?}}, warnings} (n en échantillons).
    group_of d'une tranche de retour = le premier de ses groupes (référence de ses retards, comme un bus)."""
    B = block_samples or doc.get("block_samples") or library["console"]["block_samples"]["default"]
    M = read_margin(doc, library) if read_margin_samples is None else read_margin_samples
    ml = lambda e: module_latency_samples(e, library, sample_rate, B, M)
    lat = lambda chain: sum(ml(e) for e in chain or [])
    buses = {b["id"]: b for b in doc.get("buses", [])}
    strips = doc.get("strips", [])
    co = compute_order(doc)
    late = co["late"]
    rets = {s["id"]: s for s in strips if bus_inputs(s)}
    group_of = {s.get("id"): align_key(s, doc) for s in strips if s.get("id") not in rets}
    gs = doc.get("align_groups") or []
    default = gs[0].get("id", DEFAULT_ALIGN) if gs and isinstance(gs[0], dict) else DEFAULT_ALIGN

    def tap(s, after):
        total = 0
        if after == INPUT:
            return 0
        for e in s.get("chain", []):
            total += ml(e)
            if e.get("id") == after:
                break
        return total

    O = {default: 0}
    feeds = {}                      # bus -> {groupe: [latences des départs de tranche]}
    for s in strips:
        if s.get("id") in rets:     # tranche de retour : départs comptés dans bus_in (latence héritée de son bus)
            continue
        G = group_of[s.get("id")]
        O.setdefault(G, 0)
        for x in s.get("sends", []):
            t = tap(s, x["after"])
            feeds.setdefault(x["bus"], {}).setdefault(G, []).append(t)
            O[G] = max(O[G], t)
        for d in s.get("direct_outs") or []:
            O[G] = max(O[G], tap(s, d["after"]))
    listens = [b["id"] for b in doc.get("buses", []) if b.get("kind") == LISTEN]
    for listen in listens:          # PFL / AFL : des départs STATIQUES (prélevés que le PFL soit actif ou non)
        for s in strips:            # vers CHAQUE bus d'écoute (mêmes entrées : ils ont tous la même latence)
            if s.get("id") in rets:
                continue
            G = group_of[s.get("id")]
            for tp in (pfl_tap, afl_tap):
                feeds.setdefault(listen, {}).setdefault(G, []).append(tap(s, tp(s.get("chain"))))
    groups_to = {}                  # master -> [groupes]
    for b in buses.values():
        if b.get("kind") == "group":
            for t in b.get("route_to", []):
                groups_to.setdefault(t, []).append(b["id"])
    memo_in, memo_out, memo_sin = {}, {}, {}

    def merge(ins):
        """Arrivée commune d'entrées {groupe: latence} (cf. la règle des bus d'un ou plusieurs groupes)."""
        S = sorted(set().union(*ins)) if ins else [default]
        if len(S) == 1:
            G = S[0]
            return {G: max([c[G] for c in ins if G in c], default=0)}
        Y = max(v - O[G] for c in ins for G, v in c.items())
        return {G: O[G] + Y for G in S}

    def strip_in(sid):
        """Latence à l'ENTRÉE d'une tranche : {son groupe: 0}, ou celle de son (ses) bus source (tranche de retour)."""
        if sid not in rets:
            return {group_of[sid]: 0}
        if sid not in memo_sin:
            memo_sin[sid] = merge([bus_out(b) for _, b in bus_inputs(rets[sid]) if b in buses])
        return memo_sin[sid]

    def bus_in(bid):
        if bid in memo_in:
            return memo_in[bid]
        b = buses[bid]
        ins = [{G: max(v)} for G, v in feeds.get(bid, {}).items()]
        for r in rets.values():     # départs des tranches de retour (hors départs « en retard »)
            for x in r.get("sends", []):
                if x.get("bus") == bid and ("send", r["id"], x.get("id")) not in late:
                    t = tap(r, x["after"])
                    ins.append({G: v + t for G, v in strip_in(r["id"]).items()})
        if b["kind"] == "matrix":
            ins += [bus_out(x["bus"]) for x in b.get("sources", []) if x.get("bus") in buses
                    and ("src", bid, x["bus"]) not in late]
        else:
            ins += [bus_out(g) for g in groups_to.get(bid, [])]
        if b["kind"] == LISTEN:     # PFL / AFL des bus (avant fader / fin de chaîne) + repli
            for o in buses.values():
                if o["kind"] in PFL_KINDS:
                    for t in (pfl_tap, afl_tap):
                        u = sum(ml(e) for e in _upto(o.get("chain"), t(o.get("chain"))))
                        ins.append({G: v + u for G, v in bus_in(o["id"]).items()})
            for lb in listens:      # les replis de TOUS les bus d'écoute : une latence commune (départs partagés)
                if buses[lb].get("fallback") in buses:
                    ins.append(bus_out(buses[lb]["fallback"]))
            for r in rets.values():     # PFL / AFL des tranches de retour
                for tp in (pfl_tap, afl_tap):
                    t = tap(r, tp(r.get("chain")))
                    ins.append({G: v + t for G, v in strip_in(r["id"]).items()})
        r = merge(ins)
        memo_in[bid] = r
        return r

    def bus_out(bid):
        if bid not in memo_out:
            b = buses[bid]
            add = 0 if b["kind"] == "mixminus" else lat(b.get("chain"))
            memo_out[bid] = {G: v + add for G, v in bus_in(bid).items()}
        return memo_out[bid]

    for sid in rets:                # groupe de référence d'une tranche de retour : le premier de ceux qu'elle hérite
        group_of[sid] = min(strip_in(sid))
    outs = []                       # (id, mode, {groupe: chemin})
    for b in doc.get("buses", []):
        if b.get("output") and b["kind"] != "mixminus":
            outs.append((b["id"], b.get("compensation", "aligned"), bus_out(b["id"])))
    for s in strips:
        si = strip_in(s["id"])      # {groupe: 0} pour une tranche ordinaire : le calcul d'avant
        for d in s.get("direct_outs") or []:
            outs.append(("%s/%s" % (s["id"], d["id"]), d.get("compensation", "aligned"),
                         {G: v + tap(s, d["after"]) + lat(d.get("chain")) for G, v in si.items()}))
        mo = s.get("mixminus_out")
        if mo and mo.get("bus") in buses:
            outs.append((s["id"] + "/mixminus_out", mo.get("compensation", "aligned"),
                         {g: v + lat(mo.get("chain")) for g, v in bus_in(mo["bus"]).items()}))
        pre = 0
        for e in s.get("chain", []):                  # envoi d'insert : part au plus tôt (minimale)
            if e.get("kind") == INSERT:
                outs.append(("%s/%s" % (s["id"], e["id"]), "minimal", {G: v + pre for G, v in si.items()}))
            pre += ml(e)
    direct = sorted(bid for bid, b in buses.items() if b.get("compensation") == "direct" and b.get("kind") in DIRECT_KINDS)

    def direct_sources(bid):
        """Entrées d'un bus direct, chacune à SA latence d'arrivée (aucun calage) : [(id, via, {G: n})]. Mêmes
        entrées que bus_in."""
        b, src = buses[bid], []
        for s in strips:
            if s.get("id") in rets:
                continue
            G = group_of[s["id"]]
            for x in s.get("sends", []):
                if x.get("bus") == bid:
                    src.append((s["id"], "send", {G: tap(s, x["after"])}))
        for r in rets.values():
            for x in r.get("sends", []):
                if x.get("bus") == bid and ("send", r["id"], x.get("id")) not in late:
                    t = tap(r, x["after"])
                    src.append((r["id"], "send", {G: v + t for G, v in strip_in(r["id"]).items()}))
        if b["kind"] == LISTEN:
            for s in strips:
                for via, tp in (("pfl", pfl_tap), ("afl", afl_tap)):
                    if via == "afl" and tp(s.get("chain")) == pfl_tap(s.get("chain")):
                        continue            # même prise : une seule ligne
                    t = tap(s, tp(s.get("chain")))
                    src.append((s["id"], via, {G: v + t for G, v in strip_in(s["id"]).items()}))
            for o in buses.values():
                if o["kind"] in PFL_KINDS:
                    for via, tp in (("pfl", pfl_tap), ("afl", afl_tap)):
                        if via == "afl" and tp(o.get("chain")) == pfl_tap(o.get("chain")):
                            continue
                        u = sum(ml(e) for e in _upto(o.get("chain"), tp(o.get("chain"))))
                        src.append((o["id"], via, {G: v + u for G, v in bus_in(o["id"]).items()}))
            if b.get("fallback") in buses:
                src.append((b["fallback"], "fallback", dict(bus_out(b["fallback"]))))
        return src

    def at(d, G):
        """Latence de l'entrée `d` ramenée au groupe G (écart commun entre groupes, cf. la règle multi-groupe)."""
        return d[G] if G in d else max(v - O[H] for H, v in d.items()) + O[G]

    memo_pad = {}

    def pads_of(sid):
        """Retard d'entrée d'une tranche de retour (chaque entrée amenée à la latence commune de la tranche)."""
        if sid not in memo_pad:
            s, G = rets[sid], group_of[sid]
            top = strip_in(sid)[G]
            memo_pad[sid] = {}
            for k in ("input", "input_b"):
                i = s.get(k) or {}
                src = i.get("bus") if i.get("kind") == "bus" and i.get("bus") in buses else None
                memo_pad[sid][k] = max(0, top - (at(bus_out(src), G) if src else 0))
        return memo_pad[sid]

    memo_org = {}

    def origins(bid, stack=()):
        """{tranche d'origine: {latences à la SORTIE du bus}} : par où chaque tranche atteint ce bus. Bus calé : toutes
        ses origines à sa latence nominale ; bus direct : chacune à celle de son chemin."""
        if bid in memo_org:
            return memo_org[bid]
        if bid in stack:
            return {}
        out = {}

        def put(o, n):
            out.setdefault(o, set()).add(n)
        b = buses[bid]
        add = 0 if b["kind"] == "mixminus" else lat(b.get("chain"))
        dr = bid in direct
        for s in strips:
            if s.get("id") in rets:
                continue
            for x in s.get("sends", []):
                if x.get("bus") == bid:
                    put(s["id"], (tap(s, x["after"]) if dr else at(bus_in(bid), group_of[s["id"]])) + add)
        for r in rets.values():
            for x in r.get("sends", []):
                if x.get("bus") != bid or ("send", r["id"], x.get("id")) in late:
                    continue
                t = tap(r, x["after"])
                for k in ("input", "input_b"):
                    i = r.get(k) or {}
                    if i.get("kind") != "bus" or i.get("bus") not in buses:
                        continue
                    pad = pads_of(r["id"]).get(k, 0)
                    for o, ns in origins(i["bus"], stack + (bid,)).items():
                        for n in ns:
                            put(o, (n + pad + t if dr else at(bus_in(bid), group_of.get(o, default))) + add)
        ups = [x["bus"] for x in b.get("sources", []) if x.get("bus") in buses and ("src", bid, x["bus"]) not in late] \
            if b["kind"] == "matrix" else list(groups_to.get(bid, []))
        for u in ups:                    # matrice, routes de groupes : jamais vers un bus direct (aux, écoute)
            for o in origins(u, stack + (bid,)):
                put(o, at(bus_in(bid), group_of.get(o, default)) + add)
        memo_org[bid] = out
        return out

    warnings = []
    for bid in direct:
        if buses[bid]["kind"] == LISTEN:     # PFL / AFL choisis à l'écoute, repli coupé par un PFL : pas de chemin double fixe
            continue
        for o, ns in sorted(origins(bid).items()):
            if len(ns) > 1:
                warnings.append({"code": "dual_path", "bus": bid, "origin": o, "latencies": sorted(ns)})

    Z = max((p - O[G] for _, m, ps in outs if m == "aligned" for G, p in ps.items()), default=None)
    if Z is None:                   # aucune sortie alignée : D_G n'a pas d'usage, on le pose à B + M + O_G
        Z = 0
    outputs = {}
    for oid, mode, ps in outs:
        if mode == "direct" and oid in direct:
            add = lat(buses[oid].get("chain"))
            srcs = [{"id": i, "via": v, "latency": {G: B + M + n + add for G, n in d.items()}}
                    for i, v, d in direct_sources(oid)]
            ln = {}
            for x in srcs:
                for G, n in x["latency"].items():
                    ln[G] = max(ln.get(G, n), n)
            ln = ln or {G: B + M + p for G, p in ps.items()}
            outputs[oid] = {"mode": mode, "paths": {G: n - B - M for G, n in ln.items()}, "pad": 0, "latency": ln,
                            "sources": srcs}
            continue
        if mode == "aligned":
            G0 = next(iter(ps))
            pad = O[G0] + Z - ps[G0]
            ln = {G: B + M + O[G] + Z for G in ps}
        else:
            pad = 0
            ln = {G: B + M + p for G, p in ps.items()}
        outputs[oid] = {"mode": mode, "paths": ps, "pad": pad, "latency": ln}

    pads = {sid: pads_of(sid) for sid in rets}     # retard d'entrée des tranches de retour
    return {"direct": direct, "warnings": warnings, "B": B, "M": M, "group_of": group_of, "O": O, "Z": Z, "default": default,
            "bus_in": {bid: bus_in(bid) for bid in buses}, "bus_out": {bid: bus_out(bid) for bid in buses},
            "strip_in": {s["id"]: strip_in(s["id"]) for s in strips}, "input_pad": pads,
            "order": co["order"], "late": late, "outputs": outputs}


def latency_report(doc, library, sample_rate=48000, block_samples=None, read_margin_samples=None):
    """Latence de chaque sortie : {id_sortie: {mode, latency_samples, latency_ms, groups {G: {latency_samples,
    latency_ms}}}} — calculée par `latency_plan` (voir sa doc pour la règle). `latency_samples` = la plus
    grande des latences de ses groupes (un seul groupe : la latence de la sortie, comme avant).

    Ids de sortie : l'id du bus (si `output`, hors N-1), "<sid>/<did>" (sortie directe), "<sid>/mixminus_out",
    "<sid>/<eid>" (envoi d'insert)."""
    lp = latency_plan(doc, library, sample_rate, block_samples, read_margin_samples)
    ms = lambda n: n * 1000.0 / sample_rate
    rep = {}
    for oid, o in lp["outputs"].items():
        lat = _plus_read_delay(o["latency"], doc)
        n = max(lat.values())
        rep[oid] = {"mode": o["mode"], "latency_samples": n, "latency_ms": ms(n),
                    "groups": {G: {"latency_samples": v, "latency_ms": ms(v)} for G, v in lat.items()}}
        if o.get("sources"):            # bus direct : la plus RAPIDE de ses sources aussi (la plus lente = latency)
            lo = min(max(_plus_read_delay(x["latency"], doc).values()) for x in o["sources"])
            rep[oid].update(min_samples=lo, min_ms=ms(lo))
    return rep


def latency_detail(doc, library, sample_rate=48000, block_samples=None, read_margin_samples=None):
    """Détail des latences pour l'onglet « Latences » des réglages (2026-10-18, lecture seule) : d'où vient le
    total de chaque sortie. Même source que le moteur (`latency_plan`), rien de recalculé à part.

    {fs, B, M, groups {sid: G}, outputs {oid: {mode, latency {G: n}, path {G: n}, pad, sources?, min?, max?, slowest?}},
     elements {id: [{id, kind, type, uri, label, samples}]}  (éléments de chaîne à latence NON nulle),
     bus_in {bid: {G: n}}, strip_in {sid: {G: n}}, warnings [{code, bus, origin, latencies}]}  — n en échantillons.
    Bus « direct » : `sources` [{id, via, latency}] (chaque source à SA latence), `min` / `max` (totaux extrêmes) et
    `slowest` (id de la source la plus lente) — le bus n'a plus un seul chiffre."""
    B = block_samples or doc.get("block_samples") or library["console"]["block_samples"]["default"]
    M = read_margin(doc, library) if read_margin_samples is None else read_margin_samples
    lp = latency_plan(doc, library, sample_rate, B, M)
    els = {}
    for o in list(doc.get("strips", [])) + list(doc.get("buses", [])):
        row = []
        for e in o.get("chain") or []:
            n = module_latency_samples(e, library, sample_rate, B, M)
            fx = effect_delay_samples(e, library, sample_rate)      # retard d'effet : dit, jamais compté
            if n or fx:
                row.append({"id": e["id"], "kind": e.get("kind"), "type": e.get("type"), "label": e.get("label") or "",
                            "uri": ((e.get("params") or {}).get("uri") or "") if e.get("type") == "plugin" else "",
                            "samples": int(n), **({"effect_samples": fx} if fx else {})})
        if row:
            els[o["id"]] = row
    outs = {}
    for oid, o in lp["outputs"].items():
        r = {"mode": o["mode"], "latency": _plus_read_delay(o["latency"], doc), "path": dict(o.get("paths") or {}),
             "pad": o.get("pad")}
        if "sources" in o:
            r["sources"] = [dict(x, latency=_plus_read_delay(x["latency"], doc)) for x in o["sources"]]
            tot = [(max(x["latency"].values()), x["id"]) for x in o["sources"] if x["latency"]]
            if tot:
                r["min"], r["max"] = min(tot)[0], max(tot)[0]
                r["slowest"] = max(tot, key=lambda t: t[0])[1]
        outs[oid] = r
    rd = {G: group_read_delay(doc, G) for G in set((lp.get("group_of") or {}).values())}
    return {"fs": sample_rate, "B": int(B), "M": int(M), "groups": dict(lp.get("group_of") or {}), "outputs": outs,
            "read_delay": {G: n for G, n in rd.items() if n},
            "elements": els, "bus_in": dict(lp.get("bus_in") or {}), "strip_in": dict(lp.get("strip_in") or {}),
            "warnings": [dict(w) for w in lp.get("warnings") or []]}


# LATENCE DE BASE (bloc B + marge de lecture M), préréglages de l'onglet Latences (2026-10-18). Banc dl360-1, console
# de 34 tranches (modèle Démo deux postes, EQ + compresseur actifs) + 3 plugins LV2 (ZamVerb, compresseur LSP, x42-eq),
# fil C SCHED_FIFO sur un cœur non isolé, 150 à 240 s par point. Latence mesurée par un clic (index MXL) = B + M + chemin
# au sample près, à chaque point.
#   CPU du fil (moyenne / pire fenêtre) : B 240 → 24 % / 39 % ; 192 → 25 / 42 ; 128 → 33 / 58 ; 96 → 35 / 72 ;
#   64 → 52 / 97 (1 bloc en retard) ; 48 → 57 / 123 (pire fenêtre au-delà du bloc). Le coût fixe par bloc (plugins
#   surtout) domine sous 96.
#   Retard d'écriture des sources (pire, 10 min, échantillons) : producteur au paquet de 1 ms 53 ; lecteur 72 ;
#   console d'avant ce correctif 129 (la dernière tranche attendait le calcul du bloc suivant), après 93 (B 240) / 75
#   (B 96) ; cartouchier 302 — déjà à sec quelques fois par minute avec la marge par défaut.
#   → 96 + 96 tient avec tout sauf le cartouchier et les consoles d'avant ce correctif ; le défaut ne change pas.
# FAIBLE LATENCE (2026-11-07, banc dl360-1 : tools/bench_rt + vraie console #1332 sur cœur dédié, 34 tranches, sources =
# sorties de consoles) : B 48 — calcul ~20 % du bloc, fin de bloc p99.9 ≈ 350 µs ; M 72 — 0 lecture sèche en 10 min
# (M 48 : 15 lectures sèches → trop juste). Exige un cœur DÉDIÉ (sur cœur partagé : réveils tardifs jusqu'à ~1 ms).
# FIVE PRESETS since 0.4.183 (2026-11-28, product decision: shift everything one step down, plus a wider one on top). Ids are
# labels only (matched by B, M), so they were renamed with their meaning:
#   xwide 480 + 240  for a console loaded with third-party plugins: a plugin gets 40 % of a 10 ms block. Not benched.
#   wide  240 + 144  the former « standard » (default until 0.4.182).
#   standard 96 + 96 DEFAULT (modules.json): the point measured above on a SHARED core without an RT kernel, so it holds
#         on every node, DeckLink nodes included (they stay on the stock kernel), and when the console falls back to
#         a shared core.
#   reduced 48 + 72  the former « low »: dedicated core.
#   low   16 + 72    block measured on a dedicated core: Z8, isolated core, stock kernel, 0 late blocks in 120 M
#         (09-10/11); dell-1, RT kernel, 0 in 217 M vs 7 360 on the stock kernel (11-12/11). The margin stays 72: it
#         waits for the SOURCES, not for this core, and 48 already gave dry reads (2026-11-07 above).
# New consoles start at 96 + 96; an existing console keeps its block (written in its document) and, if it never set a
# margin, follows the new default margin (144 → 96).
LATENCY_PRESETS = (("xwide", 480, 240), ("wide", 240, 144), ("standard", 96, 96), ("reduced", 48, 72), ("low", 16, 72))


def base_latency_info(doc, library):
    """Latence de base de la console : {B, M, default {B, M}, is_default, presets [{id, B, M}]}, n en échantillons."""
    c = library["console"]
    B = doc.get("block_samples") or c["block_samples"]["default"]
    M = read_margin(doc, library)
    dflt = {"B": c["block_samples"]["default"], "M": c["read_margin_samples"]}
    return {"B": int(B), "M": int(M), "default": dflt, "is_default": (B, M) == (dflt["B"], dflt["M"]),
            "presets": [{"id": i, "B": b, "M": m} for i, b, m in LATENCY_PRESETS]}


# ───────────────────────── adressage ─────────────────────────

def _flat(prefix, params):
    for k, v in params.items():
        if isinstance(v, dict):
            for p in _flat("%s.%s" % (prefix, k), v):
                yield p
        else:
            yield "%s.%s" % (prefix, k)


def _chain_paths(prefix, chain):
    for e in chain or []:
        yield from _flat("%s.chain.%s.params" % (prefix, e["id"]), e.get("params") or {})


def param_paths(doc):
    """Chemins d'adressage STABLES (par id, jamais par position) des paramètres réglables.
    À appeler sur un document canonique (défauts remplis) pour avoir la liste complète.
      strips.<sid>.chain.<eid>.params.<p>        strips.<sid>.sends.<xid>.level_db | .on
      strips.<sid>.input.gain_db | input_b.gain_db | input_active   (entrées A / B, bascule)
      strips.<sid>.chain.<eid>.params.bypass     (tout module)     strips.<sid>.mixminus_out.talk
      strips.<sid>.pfl  buses.<bid>.pfl          (s'il y a un bus d'écoute)     talkback.level_db | .dim_db
      strip_meter                                (point de mesure général des tranches)
      strips.<sid>.gen.on | sig | level_dbfs     buses.<bid>.gen.…  (surimpression du générateur)
      buses.<lid>.level_db | dim | dim_db | mono | cut | mode   buses.<lid>.solo.<id> (PFL de <id> dans CE
      monitoring)     listen_mode (alias : mode du premier)
      strips.<sid>.direct_outs.<did>.chain.<eid>.params.<p>   strips.<sid>.mixminus_out.chain.<eid>.params.<p>
      buses.<bid>.chain.<eid>.params.<p>         buses.<bid>.sources.<src_bus_id>.level_db | .on
      automix_groups.<aid>.on | range_db | attack_ms | release_ms | threshold_dbfs | mode | hold | ambient | ambient_db
      strips.<sid>.automix_weight | automix_mode (membres d'un mixage automatique)
      afv.enabled | mode | <transition>          strips.<sid>.afv.on | open | ramp_ms | own | <transition>
      (<transition> = in_delay_ms | in_ms | out_delay_ms | out_ms | shape | closed_db)
      buses.<bid>.afv.…  (groupes, aux)          — AFV : seulement les nœuds qui ont un fader
    Un module à groupes (eq4) donne params.<groupe>.<p>."""
    out = []
    has_listen = any(b.get("kind") == LISTEN for b in doc.get("buses", []))
    for s in doc.get("strips", []):
        sp = "strips.%s" % s["id"]
        out += ["%s.input.gain_db" % sp, "%s.input_b.gain_db" % sp, "%s.input_active" % sp]
        out += ["%s.gen.%s" % (sp, k) for k in GEN_FIELDS]
        out += _chain_paths(sp, s.get("chain"))
        kinds = {b.get("id"): b.get("kind") for b in doc.get("buses", [])}
        out += ["%s.sends.%s.%s" % (sp, x["id"], f) for x in s.get("sends", []) if not x.get("mirror")   # miroir : piloté par le suivi
                for f in (("on",) if kinds.get(x.get("bus")) in ASSIGN_KINDS else ("level_db", "on"))]
        for do in s.get("direct_outs") or []:
            out += _chain_paths("%s.direct_outs.%s" % (sp, do["id"]), do.get("chain"))
        if s.get("mixminus_out"):
            out += _chain_paths("%s.mixminus_out" % sp, s["mixminus_out"].get("chain"))
        if s.get("mixminus_out"):
            out.append("%s.mixminus_out.talk" % sp)
        if has_listen:
            out.append("%s.pfl" % sp)                  # alias : PFL dans le PREMIER bus d'écoute
    for b in doc.get("buses", []):
        bp = "buses.%s" % b["id"]
        out += _chain_paths(bp, b.get("chain"))
        out += ["%s.sources.%s.%s" % (bp, x["bus"], f) for x in b.get("sources", []) for f in ("level_db", "on")]
        if b.get("kind") in GEN_KINDS:
            out += ["%s.gen.%s" % (bp, k) for k in GEN_FIELDS]
        if has_listen and b.get("kind") in PFL_KINDS:
            out.append("%s.pfl" % bp)
        if b.get("kind") == LISTEN:
            out += ["%s.%s" % (bp, f) for f in LISTEN_FIELDS + ("mode",)]
            out += ["%s.solo.%s" % (bp, n) for n in [x["id"] for x in doc.get("strips", [])]
                    + [x["id"] for x in doc.get("buses", []) if x.get("kind") in PFL_KINDS]]
    if has_listen:
        out.append("listen_mode")
    out.append("strip_meter")
    if isinstance(doc.get("talkback"), dict):
        out += ["talkback.level_db", "talkback.dim_db"]
    out += ["vcas.%s.%s" % (v["id"], f) for v in doc.get("vcas", []) if isinstance(v, dict) and v.get("id") for f in ("level_db", "mute")]
    out += ["automix_groups.%s.%s" % (g["id"], f) for g in doc.get("automix_groups", []) if isinstance(g, dict) and g.get("id")
            for f in AUTOMIX_FIELDS]
    out += ["strips.%s.%s" % (s["id"], f) for s in doc.get("strips", []) if s.get("automix") for f in ("automix_weight", "automix_mode")]
    if isinstance(doc.get("afv"), dict):
        out += ["afv.%s" % f for f in AFV_DOC_FIELDS]
    out += ["%s.%s.afv.%s" % (coll, o["id"], f) for coll, o in afv_nodes(doc)
            if any(e.get("kind") == "fader" for e in o.get("chain") or []) for f in AFV_LIVE]
    return out
