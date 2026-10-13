# Console audio

Console de mixage audio modulaire sur le bus MXL. La console est un **document** (tranches, bus,
chaînes de traitement ordonnées), appliqué à chaud sans couper les sorties existantes.

- Entrées : flux audio MXL lus à un index TAI commun, ou générateur interne (1 kHz, bruit rose).
- Sorties : un flux MXL par bus marqué `output`, par sortie directe et par sortie N-1, nommé `<hôte>_<id>`.
- Latence : chaque sortie publie sa latence et son mode (aligné / minimal) dans `/state`.
- Une entrée absente ou en retard donne du silence pour la tranche et incrémente son compteur ; rien ne bloque.
- Contrôle : `/set` (réglage à chaud), `/mute`, `/structure/validate` puis `/structure/apply` (versionné).
- Le noyau DSP est une bibliothèque C livrée avec le plugin. S'il ne se charge pas (CPU sans AVX2 par
  exemple), la console refuse de démarrer et en donne la raison sur le port 8080.

Macros : actions *couper* et *rétablir* par id de tranche ou de bus. Les macros par paramètre
viendront avec le travail orchestrateur (lot 2.5).
