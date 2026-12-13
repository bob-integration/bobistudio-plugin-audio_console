# Console audio de Bobi.Studio

*[English version](README.en.md)*

Console de mixage audio modulaire sur le bus MXL.
Sous-module de [bobi.studio](https://github.com/bob-integration/bobistudio), monté sur `plugins/audio_console/`.
Sa partie orchestrateur vit dans [`services/audio`](https://github.com/bob-integration/bobistudio-service-audio) :
les deux s'installent ensemble.

## Ce que ça fait

- **Tranches et bus** mono ou stéréo : départs aux, groupes, VCA, masters, matrices, N-1, sorties directes,
  retours d'effet, boucles externes.
- **Outils intégrés** sur chaque tranche : gain, filtre, EQ 4 bandes, gate, compresseur, ducker, retard,
  limiteur et limiteur true peak.
- **Plugins tiers** LV2, CLAP et VST3, hébergés dans un processus isolé : un plugin qui plante ne coupe
  pas la console. Sa latence est mesurée et compensée.
- **Calage** : la latence de chaque traitement est compensée pour que les tranches restent en phase.
  Les sources qui arrivent en retard (capture SDI) se recalent par groupe.
- **Automatismes** : mixage automatique, audio qui suit la vidéo, fader start.
- **Écoutes** et pré-écoute, y compris dans le navigateur.
- **Mesure** : vu-mètres, corrélation, historique du niveau, journal des saturations, sonie R128.
- **Mémoires** : scènes, shows, mémoires d'outil, bibliothèques.
- **Plusieurs opérateurs** : zones, droits, répartitions personnalisées, journal d'exploitation.

Une modification de la console ne coupe jamais les sorties en cours. Elle s'applique d'un bloc, en
direct. Si elle change la latence d'une sortie, la console l'annonce et demande confirmation.

## Latence

La latence de base d'une sortie est la somme de deux attentes : le **bloc** (la console accumule des
échantillons avant de les calculer) et la **marge de lecture** (le temps laissé aux sources pour écrire).

- **Le moteur** est écrit en C et tourne sur un cœur réservé. Il calcule par blocs de 16 échantillons
  (0,33 ms) et accepte une marge de 0,33 ms : **0,67 ms** au plus court.
- **Les préréglages** laissent plus de marge, pour attendre des sources qui n'écrivent pas toutes
  à l'heure, et un bloc plus grand pour un cœur partagé ou une console chargée : de 1,8 ms (Faible
  latence, bloc de 16) à 15 ms. Le défaut, Standard, vaut 4 ms et tient sur un cœur partagé.

## Vues

Console, vue classique, ordre du signal, synoptique, tranches et bus, I/O. Tout se fait à la souris
comme au doigt : l'iPad est la référence tactile.

## Contrôle

Chaque réglage continu est pilotable par les macros (`param_tree`). Les actions discrètes (rappel de
scène, mute, start-stop) sont dans `actions[]`. `GET /state` rend l'état de la console ; `:8080`
publie les compteurs du moteur.

## Licence

GNU GPL v3 ou ultérieure — voir `LICENSE`.
