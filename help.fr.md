# Console audio

Console de mixage audio modulaire sur le bus MXL. La console est un **document** (tranches, bus,
chaînes de traitement ordonnées), appliqué à chaud sans couper les sorties existantes.

- Entrées : flux audio MXL lus à un index TAI commun, ou générateur interne (1 kHz, bruit rose).
- Sorties : des flux de 8 canaux remplis par un patch (bus, sorties directes, retours N-1), plus les
  masters et l'écoute exposés directement ; nommés `<hôte>_<id>`.
- Sorties directes : autant qu'on veut par tranche, chacune à son point de prélèvement (Ordre du signal :
  « Ajouter une sortie directe », puis glisser la pastille sous un autre bloc). Chacune se patche à part.
- Inserts : autant qu'on veut par tranche, à leur place dans la chaîne (Ordre du signal : « Ajouter un
  insert », glisser le bloc). L'ENVOI se patche dans un flux de sortie, le RETOUR arrive par une prise ;
  la console compense bloc + marge + la latence déclarée du traitement. Actif / Inactif à chaud (macros) ;
  inactif ou retour absent, le signal passe tel quel à la même latence, jamais de silence.
- Vu-mètres de tranche : par défaut en fin de chaîne (ce qui part au mix). Réglage général « Vu-mètres :
  Fin de chaîne / Pré-fader » (page Tranches, à chaud, macros) : en pré-fader, la mesure se prend avant le
  mute et le fader, on voit donc le niveau d'une tranche coupée. Chaque vu-mètre est aussi un petit drapeau « VU »
  dans l'Ordre du signal, planté sur le câble juste après le bloc qu'il mesure, à glisser sur n'importe quel autre (creux : suit le
  réglage général ; plein : placé à la main) ; placé à la main, il ne suit plus le réglage
  général (« Suivre le réglage général » pour l'y ramener).
- Patch (Configuration → Patch) : le PATCH, pas le routage (les départs restent sur la console).
- Key / sidechain (compresseur, gate) : le détecteur écoute une autre tranche, un bus ou une prise patchée dans la
  grille ; coupe-bas du key. Ducker : « Ducker… » dans la fiche, la tranche baisse d'une profondeur FIXE (Plage)
  quand l'autre parle — seuil sur le key, attaque, maintien, relâche ; toujours sur une autre source, un seul gain
  pour tous les canaux.
- Lien stéréo (compresseur, gate) : un seul détecteur pour les deux canaux, l'image ne bouge pas. Mode d'entrée
  stéréo (Configuration) : inverser G/D, une seule voie, somme mono, M/S.
- VCA : groupes de commande (sans signal) ; colonnes à gauche de la vue Console, « VCA n » déploie ses membres ;
  affectation en Configuration, sélection multiple ou mode Construction ; Mute Safe dans la carte de la tranche.
- Mixage automatique de micros (Configuration → Bus → « + Automix » ; appartenance et poids dans la carte de
  chaque tranche) : le gain se partage entre les micros du groupe selon qui parle. Un seul qui parle est à
  0 dB, deux à égalité à −3 dB chacun, les inactifs descendus au plus de la Plage ; la somme des gains en
  puissance reste constante, le bruit de fond et la repisse ne montent donc pas quand plusieurs micros sont
  ouverts. Pendant les silences (aucun micro au-dessus du Seuil), le dernier partage tient : le dernier qui a
  parlé reste ouvert, pas de pompage entre deux phrases. Attaque / Relâche : vitesse à laquelle un micro prend
  ou rend sa part. Poids : priorité d'un micro (+6 dB = part ×4 à niveau égal). Le niveau se mesure
  avant le fader (le fader garde l'équilibre, il ne décide pas qui parle) ; le gain s'applique juste après
  (les départs pré-fader n'en dépendent pas) ; un micro coupé ou fader fermé sort du partage. Témoin
  « AUTO −n » sous le nom de la tranche (atténuation courante, aussi dans `/state`). Tout se règle à chaud
  et par macro (marche / arrêt, plage, temps, seuil, poids).
- Audio suit la vidéo (AFV) : dans la carte d'une tranche (ou d'un groupe, d'un aux), « Suit la vidéo » et ses
  sources (mélangeur vidéo + entrée). La tranche s'ouvre en fondu quand une de ses sources passe au programme et se
  referme quand elle le quitte ; le fader ne bouge jamais (le gain se plie dedans, comme un VCA). Réglages de la
  console : en service (hors service, tout se rouvre), ouvrir dès la préparation, fondu calé sur la transition
  vidéo. Pilotable par les macros (tranche, console) ; l'état vivant est dans /state (`afv`).
- Écoute : transport au choix — non compressé (~1,5 Mbit/s) ou Opus en WebRTC (~100 kbit/s, ~60 ms de plus) pour
  une liaison faible ; WebRTC demande la passerelle WebRTC avec son relais d'écoute.
- Synoptique : câbles colorés par type ; toucher un nœud ne garde que ses câbles ; tirer un câble depuis une
  pastille (ou toucher la pastille puis la destination) crée l'affectation, le départ, la route ou la source.
- Mode Construction (vue Console, droit de configurer) : des « + » partout où l'on peut ajouter (départ aux,
  traitement, Direct Out, N-1, aux, tranche, bus) ; appliqué aussitôt, ou regroupé pour un seul « Appliquer ».
- Affectations : rangée de cases (une par bus, couleur par type), un appui ouvre les boutons ; la fiche a les
  sections Affectations, Sorties (Direct Out, N-1 qui suit un bus) et, pour une matrice, Sources.
- Fiche décrochée : « Décrocher ↗ » ouvre la fiche dans une autre fenêtre (2e écran) ; elle suit la sélection
  ou reste verrouillée sur sa tranche ; « Rattacher » la remet dans la console.
- Sélection multiple (vue Console) : un mode ; les numéros cochent les tranches, le panneau du bas agit sur
  toutes (mute, PFL, entrée A/B, générateur, niveau et départs en relatif). Sélections nommées : pour soi ou
  pour la console.
- Départs et affectations : vers un aux ou un N-1, un départ a un point de prélèvement et un niveau ; vers un
  GROUPE ou un MASTER, c'est une AFFECTATION — en fin de chaîne, à 0 dB, une seule par bus, marche / arrêt.
  Entrées : les sources en lignes — générateurs internes, puis une ligne par flux d'entrée de 8 canaux
  (repliée, la case montre le canal patché ; dépliée, un toucher patche ou dépatche) — et les destinations
  en colonnes : chaque tranche (A, B, retours de ses inserts) et l'ordre. Sorties : les signaux de la
  console (bus, monitorings, retours N-1, sorties directes, envois d'insert) en lignes, les flux de sortie
  × 8 canaux en colonnes ; un signal stéréo prend deux canaux à la suite. Recherche et filtres (A, B,
  inserts, monitoring, non patchés), tri des flux (ordre de la console, nom, les plus utilisés, nœud) ;
  glisser en diagonale sur un flux déplié (appui long au doigt) câble 1→1, 2→2… d'un coup ; cibles de 44 px.
- Sources d'écoute externes (panneau Monitoring) : chaque monitoring peut recevoir des prises à écouter
  (off-air, PGM d'une autre régie…), patchées dans la grille ; son repli (sans PFL) est un bus ou l'une
  d'elles, entendue au plus tôt, sans retard d'alignement.
- Deux entrées par tranche (A principale, B secours, chacune son gain) : Ordre du signal → deux blocs, Entrée A
  et Entrée B (chacun : source, gain), et le Générateur, reliés à la chaîne par un COMMUTATEUR : un toucher
  bascule A / B (fondu de 20 ms, jamais automatique) ; le générateur en service prend la main. Vue détaillée : bascule
  A / B en tête de colonne.
- Identification vocale : signal « Voix » du générateur — la tranche ou le bus annonce en boucle son nom long,
  son nom court ou un texte libre (français ou anglais). La synthèse est faite par le service OPTIONNEL
  « Synthèse vocale » de l'orchestrateur (Réglages → Synthèse vocale → Installer) ; sans lui, l'option est
  signalée comme non installée. Le clip est mis en cache et renvoyé tout seul après un redémarrage de la console.
- Vue Console — dispositions : une disposition choisit les rangées affichées et leur ordre, la largeur des tranches
  et, pour l'égaliseur et la dynamique, les ÉLÉMENTS montrés (marche/arrêt, mini-courbe, gain / fréquence / Q d'une
  bande, seuil, rapport, réduction de gain…) en rotatif ou en valeur. Trois sont fournies (Standard, Son plateau,
  Téléphone) ; « Dispositions… » pour créer les siennes ou, avec le droit `console.build`, les partager à toute la
  console. « Auto » prend celle dont les bornes contiennent la largeur de l'écran ; le choix est retenu par ce navigateur.
- Vue Console — fiche de tranche : toucher le NUMÉRO en bas d'une tranche (ou son nom) la sélectionne et ouvre sa
  fiche à droite (◀ ▶ pour passer à la voisine, ⟩ pour replier) : entrée A/B et gains, générateur, courbe de
  l'égaliseur — calculée avec les formules des filtres du moteur — avec une poignée par bande à faire glisser
  (horizontal : fréquence, vertical : gain), onglets de bande, type et rotatifs (filtre : pente 6 à 24 dB/octave,
  Butterworth) ; pour chaque compresseur, gate et
  limiteur : courbe de transfert, réduction de gain et ses dernières secondes, rotatifs ; départs, inserts, MUTE / PFL / ORDRE.
- Générateur en surimpression (vue Console : « GÉN » ; vue détaillée : signal 1 kHz ou bruit rose, niveau) :
  sur une TRANCHE il remplace son entrée et traverse traitements et fader ; sur un BUS (master, groupe,
  aux, matrice) il remplace sa sortie, après sa chaîne, à niveau fixe. Le câblage reste en place : on
  identifie une tranche ou un départ sans rien débrancher. Fondu de 20 ms ; coupé, il ne coûte rien.
  Tout se règle à chaud et par macro.
- Monitorings : autant qu'on veut. Un par défaut ; dans le panneau Monitoring, chacun choisit celui-là ou
  « Créer le mien » (nommé d'après lui ; le choix est retenu par ce navigateur). Chaque monitoring a SES PFL,
  son mode PFL / AFL, ses contrôles (niveau, dim, mono, cut), son repli et son flux ; l'écoute dans le
  navigateur suit le monitoring choisi. Macros : « PFL dans un monitoring » (tranche ou bus) ; les chemins
  d'avant (`strips.<id>.pfl`, `listen_mode`) pilotent le monitoring par défaut. Avec des zones, on n'écoute
  que les tranches de ses zones.
- Latence : chaque sortie publie sa latence et son mode (aligné / minimal) dans `/state`, par groupe de calage.
- Groupes de calage (Configuration → Tranches → « Calage… », et sur chaque carte) : la console garde la phase
  DANS un groupe (les micros d'un même plateau) et n'ajoute aucun retard ENTRE groupes — une source externe
  indépendante (duplex, téléphone, lecture) ne paie pas l'insert d'un micro du plateau. « Libre » = un groupe à
  elle seule. Par défaut un seul groupe (« Principal ») : tout est aligné, comme avant. Une sortie a donc une
  latence PAR groupe (« PGM · Plateau 17 ms, Duplex 9 ms »), et un saut n'est annoncé que pour les groupes
  touchés. Avertissement si une même source entre dans deux groupes (filtre en peigne possible).
- Une entrée absente ou en retard donne du silence pour la tranche et incrémente son compteur ; rien ne bloque.
- Composition : vue **Configuration** (droit `console.build`) — la FORME de la console, pas
  l'exploitation. Page Tranches : toutes les tranches en petit (vu-mètre, état de la source : présente,
  attendue et absente, aucune, coupée), par blocs de 8 ou 16, pages de 64 au-delà ; le bloc choisi en
  grandes cartes (nom long, nom court, mono / stéréo, source flux et canaux ou générateur). Glisser une
  mini-tranche la déplace (appui long au doigt) ; Maj+clic ou la case d'une carte sélectionne, pour
  passer en mono / stéréo, renommer en série ou supprimer d'un coup. Ajout de 1 à 64 tranches avec un
  modèle de nom (« Invité {n} ») et une position ; elles arrivent coupées, sans source, avec un départ
  vers le premier master. Au-delà de 64 tranches, des pages de 64 ; le DÉPÔT (en haut, à côté des
  onglets) emporte des tranches d'une page à l'autre — elles restent à leur place et fonctionnent tant
  qu'on ne les a pas posées, « Vider » annule. Page Bus : rangés par type, mêmes mini-bus ; nom, largeur, latence. Tout bus a
  une sortie. Départs, sorties directes, retours N-1, affectation des groupes et sources des matrices
  relèvent de l'exploitation et ne sont pas dans cette vue. Une suppression annonce d'abord ce qu'elle
  emporte (départs, sorties, zones).
- Gabarits : « Gabarits… » (ouvert d'office sur une console vide) — Interview, Plateau débat, Multiplex,
  Vide. Remplace tranches et bus ; ce qui disparaît est annoncé avant d'appliquer. Forme seulement.
- Libellés liés : « Nom long → page Libellés » / « Nom court → page Libellés » (vue Configuration)
  choisissent le niveau que remplit le nom de chaque sortie ; une modification sur la page Libellés
  renomme le bus ou la tranche. Nom court vide = déduit du nom.
- Tactile : les glissers (Configuration, Ordre du signal) passent par les événements pointer — appui
  long au doigt — et non par le glisser-déposer du navigateur, inopérant sur iPad.
- Temps réel : une modification de structure se prépare hors du fil audio (compilation qui cède la main,
  rapport de latence, copie). Le ramasse-miettes automatique de Python est coupé : un fil d'entretien à
  priorité basse démonte les plans remplacés et collecte (complète au plus une fois par heure) ;
  compteurs dans `/state.gc`.
- Contrôle : `/set` (réglage à chaud), `/mute`, `/structure/validate` puis `/structure/apply` (versionné).
- Le noyau DSP est une bibliothèque C livrée avec le plugin. S'il ne se charge pas (CPU sans AVX2 par
  exemple), la console refuse de démarrer et en donne la raison sur le port 8080.
- Sources des tranches : une tranche alimentée par un producteur qui publie l'état de ses flux (cartouchier
  aujourd'hui) affiche, dans la rangée « Source en cours », le titre, le décompte restant au dixième (couleur
  d'alerte sous le seuil du producteur) et intro / fin avec leur propre décompte. Rien sur la page publique.
- Fader start : fiche d'une tranche (Tranches et bus) → « Lier à un lecteur… » : producteur, lecteur, et à la
  fermeture arrêt / pause / rien. Le lien est un déclencheur du projet (droits des déclencheurs : éditeur) ;
  badge FS sur la tranche ; il se retire au même endroit.
- Panneau cartouchier : bouton de la barre du haut, présent dès qu'un cartouchier alimente une prise (ou s'il
  est choisi dans Réglages → Cartouchier). Il monte l'interface du cartouchier lui-même.

Macros : actions *couper* et *rétablir* par id de tranche ou de bus. Les macros par paramètre
viendront avec le travail orchestrateur (lot 2.5).
