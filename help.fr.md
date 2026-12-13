# Console audio

Console de mixage audio modulaire sur le bus MXL. La console est un **document** (tranches, bus,
chaînes de traitement, routage) appliqué à chaud : une modification ne coupe pas les sorties qui tournent.

Tout se fait à la souris comme au doigt. Sur tablette, un glisser se fait par un **appui long** suivi du
déplacement, ou par **toucher puis toucher** (toucher l'objet, puis sa destination). Les cibles font 44 px.

## Prise en main

### La barre du haut

Une seule ligne, de gauche à droite :

- **Les vues**, en icônes (le nom s'affiche au survol) : **Console**, **Vue classique**, **Ordre du signal**,
  **Synoptique**, **Tranches et bus**, **I/O**.
- **Les outils de la vue en cours.** Dans la vue Console :
    - le menu **Vue des tranches** : quelles rangées montrer et dans quel ordre (voir plus bas) ;
    - le menu **Vue à l'écran** : **Toute la console**, l'une de vos répartitions, ou **Celle de ma surface** ;
      **Répartitions…** en dernière ligne ouvre l'éditeur ;
    - les **pages** (◀ Page ▶) quand une répartition est affichée ;
    - **Sélection multiple** et **Construction**, en boutons-icônes.
- **L'alerte CLIP**, cachée tant que rien n'a saturé (voir « Mesure »).
- **L'état** en texte court : pastille de connexion, CPU, blocs en retard, latence. La version et le motif
  d'une erreur sont dans l'infobulle.
- À droite : **Scènes**, **Cartouchier** (s'il y en a un), **Zones**, **Réglages**, et le **casque**.

Le **casque** écoute la console d'un appui, sans ouvrir les réglages. Vert : on écoute. Rouge : l'écoute a
échoué. Orange : le navigateur attend un toucher pour rendre le son (au retour sur la page, sur tablette) ;
un appui sur le casque reprend alors l'écoute. Sur toutes les pages de l'orchestrateur, un casque dans le coin
de la barre signale ce qu'on entend ; un appui liste les sources (console, monitoring, PFL ou repli).

**Réglages** ouvre une page à part entière à la place de la vue ; un second appui ramène à la vue d'avant.

### La vue Console

Les tranches côte à côte, avec les VCA à gauche. Toucher le **numéro** en bas d'une tranche (ou son nom) la
sélectionne et ouvre sa fiche.

Une **vue des tranches** choisit les rangées affichées, leur ordre, la largeur des tranches et, pour
l'égaliseur et la dynamique, les éléments montrés (marche / arrêt, mini-courbe, gain, fréquence ou Q d'une
bande, seuil, rapport, réduction de gain…) en rotatif ou en valeur. Quatre sont fournies : **Standard**,
**Son plateau**, **Téléphone** et **Vue d'ensemble**. **Auto** prend celle qui convient à la largeur de
l'écran. **Vues des tranches…** permet de créer les siennes et, avec le droit de configurer la console, de
les partager à toute la console.

La **Vue d'ensemble** montre tout : mini-courbe d'EQ, filtre, historique de réduction de gain, inserts et
plugins, départs aux en barres (une ligne par aux, alignée d'une tranche à l'autre), sorties directes,
historique du niveau. Un toucher ouvre l'outil.

Une rangée qu'on peut ajouter à toute vue : **Affectations** (une case par bus, couleur par type : master
rouge, groupe bleu, aux jaune, matrice violet, N-1 cyan, direct out gris ; pleine = affectée).

### Le popup d'outil et la fiche complète

Toucher un outil dans une tranche (puce **EQ**, **HPF**, **COMP**, **GATE**, **DUCK**, **LIM**, **PLUG**, ou une
mini-courbe) ouvre **cet outil seul dans un popup**, avec ses vrais réglages : courbe à poignées, bandes,
rotatifs, interrupteur. **Fiche complète** bascule sur le panneau latéral. Le popup se ferme par ✕, Échap ou
un toucher ailleurs. On peut préférer la fiche latérale à chaque toucher : Réglages › Affichage → **Réglage au
toucher**.

**Bypasser sans ouvrir** : **Maj + clic** sur un traitement — puce d'outil, mini-courbe, historique de réduction,
plugin, insert externe, en-tête **EQ** / **COMP** de la vue classique, bloc de l'Ordre du signal, puce de la fiche —
le bypasse ou le rétablit sans rien ouvrir (même réglage à chaud que son interrupteur, journalisé pareil ; un message
le nomme). **Au doigt** : un **appui long** (ou un clic droit) sur un traitement qu'un toucher ouvre propose
**Bypass** / **Rétablir** et **Ouvrir les réglages** ; là où un toucher bascule déjà (en-têtes de la vue classique,
puces de la fiche), il suffit ; dans l'Ordre du signal, l'appui long déplace le bloc : le toucher le sélectionne et
l'interrupteur **IN** du panneau le bypasse. Un traitement bypassé est barré et marqué **BYP** dans toutes les vues.
Hors de vos zones, rien ne change (un message le dit). Les rotatifs gardent Maj pour le réglage fin.

La **fiche** de la tranche s'ouvre à droite : onglets **ENTRÉE**, **FILTRE**, **EQ**, **DYN**, **PLUGINS**,
**AFFECT.** (ou **SOURCES** pour une matrice), **SORTIES**, **DÉPARTS**, plus l'historique du niveau. ◀ ▶ passe à
la tranche voisine, **✕ Fermer** la replie.

- **Largeur** : la poignée sur son bord gauche se glisse (souris ou doigt), jusqu'à environ 60 % de la vue ;
  un double-toucher revient à la largeur par défaut. Large, ses sections passent en colonnes et les courbes
  s'élargissent. La largeur est retenue par le navigateur.
- **Décrocher** ouvre la fiche dans une autre fenêtre (2e écran). Elle **Suit la sélection** ou reste
  **Verrouillée** sur sa tranche ; **Rattacher** la remet dans la console.

### La vue classique

Des tranches de console traditionnelles : un rotatif ou un poussoir par paramètre, tout affiché d'office. De haut
en bas : nom et ligne **Lecteur**, **Source** (A / B / GÉN / TEXTE), **Générateur** (1 kHz, rose, texte, niveau),
**Trim**, **Filtre**, **EQ** (bande LF / LMF / HMF / HF, puis Fréq / Gain / Q et la courbe ; régler une bande
éteinte l'allume), **Dynamique** (compresseur, gate, limiteur, limiteur TP, avec leur réduction de gain),
**Delay**, **Inserts et plugins** (un bouton par élément, **⋯** ouvre ses réglages, **+ Plugin**), **Aux** (un
rotatif et ON par aux), **Pan**, **Affectations**, **Mute · PFL · Ordre**, puis le fader et son vumètre, avec le
long du fader une colonne **VCA** (un bouton par VCA, allumé si la tranche en est membre) et une colonne
**AUTO** (un bouton par groupe de mixage automatique) ; un toucher ajoute ou retire.

- Les blocs ont la même hauteur sur toutes les tranches : les rotatifs s'alignent en lignes, nommées dans la
  colonne de gauche. Les bus montrent les blocs qui les concernent ; un master porte sa sonie (LUFS M et mesure
  intégrée) à la place de la source, une matrice les niveaux de ses sources à la place des aux.
- **Outil absent** : rotatifs en pointillés, sans aiguille ni valeur, et **+ COMP** (+ HPF, + DELAY…) qui ajoute
  le traitement, pour qui a le droit de configurer la console.
- **Deux exemplaires** d'un outil : **1 · 2** dans l'en-tête du bloc choisit celui qu'on règle.
- La barre **Blocs** masque un bloc sur toutes les tranches ; **Tout afficher** les rétablit. Le choix est
  retenu par le navigateur.
- La vue suit **Vue à l'écran** et ses pages, comme la vue Console. Le nom ou le numéro d'une tranche ouvre sa
  fiche. Ni N-1, ni ducker, ni Trim A / B ici : ils restent dans la fiche.

### Le synoptique

Les tranches à gauche, groupes, aux et N-1 au milieu, masters et matrices à droite, reliés par des câbles
colorés par type.

- **Toucher** un nœud ne garde que ses câbles ; **Seulement ce qui y va** masque aussi les autres nœuds ;
  le panneau « Ce qui arrive dans … » permet de retirer un routage.
- **Créer un routage** : tirer un câble depuis la pastille d'un nœud vers sa destination (ou toucher la
  pastille, puis la destination). Tranche → groupe ou master : affectation ; tranche → aux : départ à −∞ ;
  groupe → master : route ; bus → matrice : source.
- **Recherche** (nom, identifiant, flux), filtres rapides **Non routées**, **Coupées**, **Avec signal**, et
  affichage par type de bus. Un compteur dit combien d'éléments sont affichés.
- **Zoom** : −, +, **Taille réelle**, **Ajuster à l'écran**, ou pincement à deux doigts.
- Chaque nœud a un **vu-mètre** vertical et un **bouton d'écoute** (PFL ou AFL selon le mode du monitoring).
  Dès qu'on écoute, un **encart** à droite montre ce qu'on écoute, le vu-mètre du monitoring et son
  historique (crête, 8 s).

**Disposition Automatique ou Libre** (barre du synoptique). En **Libre**, chaque élément se place à la main : glisser
à la souris, au doigt par **appui long** puis déplacement ; il s'aimante sur une grille fine (bouton **Magnétisme**, ou
touche **Alt** pendant le geste pour le couper) et les câbles suivent. **Maj + clic**, ou un appui long sans bouger,
ajoute un élément à la sélection ; le **lasso** (bouton, ou Maj + glisser sur le fond, ou appui long sur le fond au
doigt) en prend plusieurs ; la sélection se déplace d'un bloc, les flèches du clavier la poussent d'un cran. Glisser
le fond déplace la vue, la molette ou le pincement zoome, **Ajuster à l'écran** recadre. Les **zones** (« + Zone »)
sont des cadres titrés, redimensionnables par leur coin, d'une couleur d'identité : déplacer une zone emmène ce
qu'elle contient. Une tranche ou un bus ajouté plus tard se place seul dans sa colonne, sous les éléments déjà
placés. **Revenir à la disposition automatique** efface positions et zones (après confirmation). Comme les
répartitions, il y a une **disposition commune** (modifiable avec le droit de configurer la console, « En faire la
disposition commune ») et une **disposition personnelle** par opérateur ; sans ce droit, modifier la commune en fait
d'abord votre copie. Le menu **Afficher** (dans les deux modes, gardé avec la disposition) choisit ce que montre
chaque élément : nom long, nom court, niveaux de la page Libellés, source d'une tranche (prise, producteur, titre en
cours), latence propre (+), cumulée jusqu'à l'élément (Σ) et total d'une sortie (⇥), latence au prélèvement des câbles ;
les éléments grandissent en conséquence.

### Tranches et bus

La **forme** de la console (droit de configurer la console). En haut, le choix **Répartition générale** (la
console elle-même) ou **Répartitions personnalisées** (voir « Exploitation à plusieurs »).

- **Page Tranches** : toutes les tranches en petit (vu-mètre, état de la source : présente, attendue et
  absente, aucune, coupée), par blocs ; le bloc choisi en grandes cartes : nom long, nom court, mono / stéréo,
  source, couleur, VCA, fader start. La carte ne garde que la **forme** de la console : entrée stéréo, Suit la
  vidéo, Mute Safe et mixage automatique sont de l'exploitation et vivent dans la **fiche** de la tranche (le
  bouton **Fiche ▸** de la carte l'ouvre). Glisser une mini-tranche la
  déplace ; Maj+clic ou la case d'une carte sélectionne, pour passer en mono / stéréo, **Renommer en série…**
  ou supprimer d'un coup.
- **Ajouter des tranches** : de 1 à 64, avec un modèle de nom (« Invité {n} ») et une position. Elles arrivent
  coupées, sans source, avec un départ vers le premier master.
- Au-delà de 64 tranches, des pages de 64 ; le **Dépôt** (en haut) emporte des tranches d'une page à l'autre,
  **Vider** annule.
- **Page Bus** : rangés par type. Nom, largeur, latence, couleur ; **+ VCA**, **+ Automix**.
- **Gabarits…** (ouvert d'office sur une console vide) : **Interview**, **Plateau débat**, **Multiplex**,
  **Vide**. Ce qui disparaît est annoncé avant d'appliquer.
- **Nom long → page Libellés** / **Nom court → page Libellés** : le nom des sorties suit la page Libellés.
- **Calage…** : groupes de calage (voir « Routage »).
- Une suppression annonce d'abord ce qu'elle emporte (départs, sorties, zones).

### I/O : patch et flux

- **Flux** : les flux d'entrée (prises de 8 canaux, branchées sur la page Câbles) et les flux de sortie de 8
  canaux.
- **Patch, entrées** : les sources en lignes (générateurs internes, puis une ligne par flux d'entrée,
  repliée ou dépliée), les destinations en colonnes (entrées A et B de chaque tranche, retours d'insert,
  key, ordre).
- **Patch, sorties** : les signaux de la console (bus, monitorings, retours N-1, sorties directes, envois
  d'insert) en lignes, les flux de sortie × 8 canaux en colonnes. Un signal stéréo prend deux canaux à la
  suite ; déplié (▸), ses lignes L et R se patchent séparément.
- **Rechercher**, filtres (Entrées A, Entrées B, Inserts, Monitoring, **Non patchées**) et **Tri des flux**
  (ordre de la console, nom, les plus utilisés, nœud). Glisser en diagonale sur un flux déplié câble 1→1,
  2→2… d'un coup.

### Nouvelle console : l'assistant

Une console neuve s'ouvre sur l'**assistant de création** (pour qui a le droit de configurer ; les autres voient
« en attente de configuration »). **Démarrer** : rappeler une console enregistrée (réglages, câblage, zones au
choix), partir d'un modèle — **Standard** (4 mono + 2 stéréo, EQ et compresseur neutres, Aux 1 avant fader,
Aux 2 après fader, 2 groupes, limiteur TP à −1 dBTP sur le PGM, une Écoute), **Démo deux postes** (zones
Plateau et Machines, 32 entrées) ou un de **Mes modèles** — ou une console vierge. Puis les **dimensions**
(−/+), les **flux MXL** que la console déclare (nombre de flux d'entrée et de sortie, 8 canaux chacun) et le
**résumé**. L'assistant ne fait aucun routage : les tranches arrivent coupées et **non patchées** ; on fait le
routing interne dans l'onglet **I/O** (bouton « Ouvrir l'onglet I/O »), et l'on branche les flux d'entrée sur
la page Câbles. **Plus tard** ferme l'assistant ; **Réglages › Console** le rouvre (« Repartir de zéro »,
confirmé : la structure est remplacée) et enregistre la console comme modèle (structure seule, réglages
neutres, aucun flux branché).

Un de **Mes modèles** se règle avec les mêmes −/+ (entrées, aux, groupes, N-1, matrices, écoutes, VCA, flux) :
un élément ajouté copie le **dernier de son genre** dans le modèle (traitements, départs et leur point de
prélèvement, VCA, zone) — ou les réglages du modèle Standard quand le modèle n'en a aucun ; un élément retiré
part de la **fin**, et ce qu'il emportait (départs, sorties N-1, tranches de retour, patch, zones…) est dit
avant de créer. Rappeler une console enregistrée (avec ses zones) ou un modèle rend aussi les **droits** : un
compte qui existe ici retrouve sa zone (reconnu par son identifiant de connexion) ; pour un compte absent, le
résumé demande à qui donner la zone, ou de la laisser sans personne. Ces droits remplacent ceux des zones
concernées, et il faut le droit d'attribuer des zones (`settings.edit`) pour les reprendre.

### Mode Construction

Avec le droit de configurer, des « + » apparaissent partout où l'on peut ajouter : départ vers un aux,
traitement, Direct Out, N-1, rangée d'aux, tranche, bus, VCA. Chaque « + » s'applique aussitôt ;
**Regrouper les changements** les met en attente pour un seul **Appliquer**.

### Sélection multiple

Un mode : toucher les numéros ajoute ou retire des tranches et des bus. Le panneau du bas agit sur toute la
sélection que vous avez le droit d'exploiter : mute / **Rétablir**, PFL / **Retirer PFL**, **Toutes sur A** /
**Toutes sur B**, **GÉN 1 kHz** / **Voix** / **Couper**, niveau relatif (−3, −1, +1, +3 dB ; un fader à −∞
n'est jamais rouvert), départ relatif par aux, **AFFECTER À UN VCA**. Une sélection s'enregistre sous un nom,
**Pour moi** ou **Pour la console**.

## Traitement

### Entrée et générateur

Chaque tranche a deux entrées : **Entrée A** (principale) et **Entrée B** (secours), chacune avec son gain.
Le commutateur bascule de l'une à l'autre en fondu de 20 ms, jamais tout seul. La source d'une entrée est
une prise patchée, ou un **bus** de la console (voir « Tranche de retour »).

Une tranche stéréo a un mode d'**Entrée stéréo** : normale, inverser G / D, gauche seule, droite seule,
somme mono, M/S → G/D (fiche, section **ENTRÉE** ; droit de configurer la console).

La section **LECTEUR** de la fiche montre ce qui joue la tranche (fichier chargé ou en cours, comme la rangée
Lecteur) et son **fader start**, le même réglage que sur la carte de la tranche.

Le **générateur** (puce **GÉN**) se pose par-dessus sans rien débrancher : sinus 1 kHz, bruit rose ou
**Voix**. Sur une tranche, il remplace l'entrée et traverse toute la chaîne ; sur un bus, il remplace sa
sortie. **Voix** annonce en boucle le nom long, le nom court ou un texte, en français ou en anglais. La voix
est fabriquée par le service optionnel « Synthèse vocale » de l'orchestrateur (Réglages → Synthèse vocale →
Installer) ; sans lui, l'option est signalée comme non installée. Une console redémarrée continue
d'annoncer ses tranches toute seule.

### Outils intégrés

Tous se règlent à chaud, dans le popup ou la fiche.

- **Trim** et **Gain / polarité**.
- **Filtre** (coupe-bas ou coupe-haut) : fréquence, pente de 6, 12, 18 ou 24 dB/octave. Sa courbe ne montre
  que le filtre, avec une poignée à la coupure.
- **EQ 4 bandes** : un outil distinct du filtre. Courbe à poignées 1 à 4 (horizontal : fréquence, vertical :
  gain), pincer à deux doigts règle le Q de la bande choisie. Une bande désactivée reste dessinée en gris
  pointillé.
- **Compresseur** et **Gate** : courbe de transfert, réduction de gain et ses dernières secondes. **Lien
  stéréo** : un seul détecteur pour les deux canaux, l'image ne bouge pas.
- **Key** (compresseur, gate) : le détecteur écoute **Propre**, une autre tranche, un bus, ou une **Prise
  (grille de patch)** ; **Coupe-bas key**.
- **Ducker** (**Ducker…** dans la fiche) : la tranche baisse d'une profondeur fixe (**Plage**) quand une autre
  source parle. Seuil, attaque, maintien, relâche. Le key est toujours une autre source.
- **Limiteur** : plafond (dBFS), anticipation. Il tient la crête des ÉCHANTILLONS : entre deux échantillons, le
  signal reconstruit peut encore monter jusqu'à 3 dB plus haut.
- **Limiteur TP** : plafond en **dBTP**, anticipation, relâche. Il tient la crête VRAIE (UIT-R BS.1770 : le signal
  reconstruit entre les échantillons, suréchantillonnage ×4), celle que lit un mesureur dBTP après la console. Il
  coûte plus cher, ajoute 0,7 ms à son anticipation et coupe au-dessus de 20 kHz (21 kHz : −3 dB). Anticipation :
  0,5 ms au moins, réglable aussi dans sa fiche, où deux choix la nomment : **Faible latence · 0,5 ms** (défaut d'un
  limiteur neuf : le plafond reste tenu, l'attaque est moins propre — léger grain sur les transitoires et les basses
  quand il travaille) et **Précis · 1,5 ms** (attaque plus douce, 1 ms de plus).
- **Retard** : un **effet** — il décale SA tranche, et elle seule, par rapport aux autres (une ambiance à recaler, un
  micro éloigné). Il n'est pas compensé : la console ne retarde pas les autres tranches pour lui, la latence des
  sorties ne change pas. L'onglet **Latences** le montre quand même, dans « Ce qui ajoute de la latence », marqué
  « effet, hors calcul ». Le **contourner** l'enlève (avec un fondu). Option **Compensé par le calage** (éteinte par
  défaut) : l'ancien comportement — le retard compte comme une latence de traitement, toutes les tranches du groupe
  sont retardées d'autant pour rester en phase, et le contourner ne l'enlève pas ; à réserver au cas où l'on veut
  justement retarder tout le groupe.

Un même outil peut figurer plusieurs fois sur une tranche : chacun a sa section, numérotée, et sa propre
réduction de gain.

Un réglage qui change une latence (retard compensé, anticipation du limiteur) passe par une modification de
structure : la console annonce le saut de latence et demande confirmation.

### Ordre du signal

La vue **Ordre du signal** sert à **ordonner** la chaîne, pas à régler les traitements : sélectionner un
module offre avancer, reculer, retirer, IN, et ses réglages de structure (anticipation, retard).

- **Ajouter un insert** : traitement extérieur. L'envoi se patche dans un flux de sortie, le retour arrive
  par une prise ; la console compense la latence déclarée. Inactif ou sans retour, le signal passe tel quel,
  jamais de silence.
- **Ajouter une sortie directe** : glisser sa pastille sous un autre bloc change son point de prélèvement.
- **Vu-mètres** : le petit drapeau « VU » sur le câble se glisse après n'importe quel bloc. Creux, il suit le
  réglage général (**Fin de chaîne** ou **Pré-fader**, page Tranches et bus) ; plein, il est placé à la main
  (**Suivre le réglage général** pour l'y ramener).

### Plugins

La console accueille des plugins audio aux formats LV2, CLAP et VST3 (Linux), installés sur l'orchestrateur
(Réglages → Plugins audio, droit de gérer les plugins audio). Les trois formats sont traités de la même façon :
même bac à sable, même temps réel, latence déclarée, état enregistré ; le sélecteur indique discrètement le
format de chaque plugin.

- **Ajouter** : **+ Plugin** dans la rangée Inserts · plugins, ou **Plugin…** dans le mode Construction et
  dans l'Ordre du signal. En tête de la liste, une rangée de **familles** avec le nombre de plugins de
  chacune : **Toutes**, **Dynamique**, **EQ et filtres**, **Réverbe**, **Délai**, **Modulation**,
  **Saturation**, **Spatial**, **Channel strip**, **Mesure**, **Utilitaires**, **Générateurs** (une famille
  vide n'apparaît pas). La liste est groupée sous ces titres, la recherche reste disponible, et la dernière
  famille choisie est retenue. Un plugin dont une bibliothèque manque n'est pas proposé. Le même filtre par
  famille existe dans Réglages → Plugins audio.
- **Régler** : onglet **PLUGINS** de la fiche ou popup. Tout plugin a une **interface générique**, construite
  à partir de ce qu'il déclare : une section **Essentiels**, puis les groupes déclarés par le plugin (par
  exemple **Bande 1**, **Bande 2**…), puis **Avancé**, replié. Les listes de choix portent leurs noms, les
  marche / arrêt sont des interrupteurs, les valeurs ont leur unité et une précision adaptée. Une section
  **Mesures** montre en direct ce que le plugin publie (niveaux, réduction de gain…). Un réglage marqué
  « Réglage coûteux » peut faire passer des blocs sans traitement quand on le change.
- **Vues dédiées** : quelques plugins ont une vue propre, avec **Tous les paramètres** pour passer à
  l'interface générique (et **Vue dédiée** pour revenir) :
    - égaliseurs : x42 fil4 (courbe d'EQ à poignées) ; LSP Parametric Equalizer, 8 ou 16 bandes (courbe
      **approchée** : les modes de filtre propres au plugin ne sont pas reproduits, et la vue le dit) ;
    - dynamique : x42 dpl, x42 darc, LSP Compressor et ZamComp (courbe de transfert et réduction de gain ;
      un plugin qui ne publie pas sa réduction de gain n'affiche que la courbe) ;
    - mesureurs x42 : BBC PPM, BBC M6, EBU, DIN, nordique, VU, corrélation, K-meter (K-12, K-14, K-20),
      true peak, et le spectre en tiers d'octave.
- **Interface native** : l'interface graphique fournie par le plugin lui-même, montrée dans un panneau de la
  page quand un conteneur **Interfaces natives LV2** (plugin `plugin_gui`) est déployé et sait afficher ce
  plugin — sinon le bouton n'apparaît pas, et l'interface générique et les vues dédiées en tiennent lieu.
  Droit requis : exploiter les plugins. **Une seule interface native ouverte à la fois par console** : en
  ouvrir une autre ferme la précédente ; la fiche le dit avant (« Ouvrir quand même » / « Annuler ») quand
  la précédente est dans votre page, et un message dit qui l'a fermée quand c'était celle d'un autre. Au
  doigt : toucher = clic, glisser un doigt = tourner un bouton ; deux doigts déplacent et zooment le
  panneau. L'interface se ferme seule quand la page disparaît (onglet fermé, iPad en veille : 15 s).
  Les graphes qu'un plugin envoie par messages (courbes temps réel des LSP) restent vides ; boutons,
  réglages et mesures fonctionnent.
- **Enregistrer l'état du plugin** garde aussi son état interne (ce que ses réglages ne disent pas),
  restauré au chargement suivant.
- **Latence** : si le plugin a une latence que la console ne compense pas encore, la fiche le signale avec
  **Compenser** (saut de latence confirmé). Au-delà d'une seconde, le plugin « ne peut pas être calé » : à
  éviter à l'antenne. Un plugin qui ne répond pas à l'impulsion de contrôle est signalé « latence non
  vérifiée ».
- **Plugin trop lourd ou défaillant** : chaque plugin tourne isolé. S'il est en retard, s'arrête ou rend une
  valeur aberrante, le signal **passe sec** (non traité) pendant ce bloc ; la latence et le calage ne
  bougent pas. La fiche compare son temps de calcul par bloc au budget disponible : « Proche de la limite »,
  puis « **Trop lourd pour ce cœur** », avec le nombre de blocs passés sans traitement.
- **Taille de bloc** : quelques plugins n'acceptent que des blocs de 256 échantillons (ZamVerb, par exemple), alors
  que la console travaille par 240. La console les regroupe d'elle-même pour eux seuls ; la fiche l'indique, avec
  les 240 échantillons de latence en plus, que **Compenser** prend en compte comme le reste de la latence du plugin.
- **Temps réel** : les plugins tournent en temps réel juste sous le fil audio de la console, qui garde
  toujours la priorité. Un plugin dont un fil tourne sans jamais s'arrêter est arrêté par le système (au
  bout de 200 ms de calcul), puis relancé ; le son passe sec en attendant.
- **Cœurs des plugins** (Réglages › **Cœurs des plugins**) : par défaut les plugins partagent le cœur de la
  console, avec 40 % de chaque bloc à eux tous (2 ms pour le bloc standard de 5 ms, 0,4 ms en Faible latence ;
  au-delà, le bloc passe sec plutôt que d'arriver en retard). Pour des plugins lourds, on peut leur **dédier** un ou
  deux cœurs, réservés à cette console : leur budget passe à 70 % du bloc (3,5 ms en standard), sans latence ajoutée. Changer ce nombre
  **recrée** la console (coupure de quelques secondes) : à faire hors antenne.
- **Fil audio seul** : désactivé par défaut. Si l'on donne à la console un processeur de plus que ses cœurs, son
  fil audio garde le premier pour lui seul et ses autres fils (interface, vu-mètres) passent sur le second ; le
  journal de la console le dit au démarrage. Mesuré sur la Z8, c'est moins bon que le partage : à essayer en
  connaissance de cause.

## Routage

### Départs aux

Un départ vers un aux a un point de prélèvement et un niveau. Tous les aux sont proposés sur chaque tranche :
dans la fiche, section **Départs**, « **Ajouter un départ :** » montre un bouton **+ Aux** pour chaque aux sans
départ ; le départ est créé à −∞, au même point de prélèvement que les autres départs aux de la tranche.

### Affectations aux masters et aux groupes

Vers un groupe ou un master, c'est une **affectation** : en fin de chaîne, à 0 dB, une seule par bus,
marche / arrêt. Basculer une affectation existante est immédiat ; en créer une demande le droit de
configurer la console. Elles se règlent dans la rangée **Affectations** (un appui ouvre les boutons) ou
l'onglet **AFFECT.** de la fiche. Un groupe s'affecte aux masters de la même façon.

### Matrices

Un bus (master, groupe, aux) choisit **depuis sa propre case Affect.** les matrices dans lesquelles il entre.
Les **niveaux** se règlent dans la fiche de la matrice, onglet **SOURCES** (niveau, **ACTIVE**, retrait,
+ source). Une source coupée garde son niveau.

### N-1 et sorties directes

Onglet **SORTIES** de la fiche d'une tranche :

- **Direct Out** : choisir le **Point de prise**, puis « + Direct Out ». Elle se patche ensuite dans un flux
  de sortie.
- **Retour N-1** : le mélange d'origine moins cette tranche. Il suit le Master 1 par défaut ; on peut choisir
  un autre master, groupe ou aux, ou **Manuel** (ce qui y entre se règle alors par des départs). **ORDRE**
  envoie l'ordre dans ce N-1.

### Tranche de retour d'effet

La source d'une tranche peut être un **bus** de la console (aux, groupe, master ou matrice ; jamais un N-1 ni
un monitoring) : dans le choix de la source, « Bus · FX1 » à côté des prises. Usage type : aux → tranche de
retour (avec la reverb) → master.

- Raccourci : sur la carte d'un aux (Tranches et bus), **Créer la tranche de retour** crée une tranche dont
  la source est ce bus, affectée au master, sans départ vers l'aux, arrivée coupée.
- Un bus stéréo sur une tranche mono est sommé ((G+D)/2) ; un bus mono sur une tranche stéréo est dupliqué.
- **Calage** : la tranche de retour hérite de la latence de son bus puis de sa chaîne, et arrive calée au
  master comme tout autre chemin, sans retard ajouté.
- **Boucles refusées** : une tranche qui renverrait vers le bus qui l'alimente, même indirectement, est
  refusée, à la modification comme quand on rallume un départ.

### Boucles externes

Une sortie de la console recâblée sur l'une de ses propres prises, et dont le signal reviendrait à ce même
flux par le routage, est **refusée** : depuis la console comme depuis la page Câbles, et aussi quand on
rallume à chaud un départ ou une source de matrice. Le message nomme la boucle. Renvoyer une sortie sur une
entrée reste permis quand le signal n'y revient pas. Éteindre n'est jamais refusé.

### Groupes de calage

**Calage…** (Tranches et bus) : la console garde la phase **dans** un groupe (les micros d'un même plateau)
et n'ajoute aucun retard **entre** groupes : une source indépendante (duplex, téléphone, lecture) ne paie
pas l'insert d'un micro du plateau. **Libre** = un groupe à elle seule. Par défaut, un seul groupe
(« Principal »). Une sortie a donc une latence par groupe. Un avertissement signale une même source entrée
dans deux groupes (filtre en peigne possible).

**Délai de lecture d'un groupe** : une source qui livre son son plus tard que les autres (capture SDI : l'audio
arrive par paquets d'une image, 20 à 40 ms après l'instant qu'il porte) n'est lue que si son groupe l'attend.
Mettez ses tranches dans un groupe (par exemple « SDI ») et réglez son délai : seules ces tranches attendent, la
console et les autres groupes ne bougent pas, la latence des sorties le compte. La console mesure en continu le
retard réel de chaque source, l'affiche dans le panneau et **propose** la valeur (« Reprendre la mesure » la met en
attente, **Appliquer** l'envoie) — elle ne la change jamais seule. Une source qui arrive après le point de lecture de
son groupe est signalée : pastille rouge « ⏱ » sur la tranche, état « en retard » dans la configuration, ligne au
journal d'exploitation avec le réglage qui manque. Maximum 200 ms ; au-delà, la console le dit.

**Lecture au fil de l'eau** (choix **Calée / Au fil de l'eau** de chaque groupe, dans le même panneau) : pour les
sources dont le moment d'arrivée n'a pas d'importance — lecteurs, cartouchier, retours, musique. Chaque source du
groupe est lue dès qu'elle arrive, juste derrière sa propre écriture (2 ms de garde) : le délai est **automatique**,
la source n'est jamais lue à sec et ne retarde personne, ni la console ni les micros. Si elle prend du retard, le
délai monte aussitôt ; s'il redescend, c'est seulement sur un passage silencieux, pour que le saut ne s'entende pas.
La pastille « 〰 » de la tranche et le panneau montrent le délai du moment ; la latence publiée des sorties ne le
compte pas (il varie). Les sources d'un tel groupe ne sont pas en phase entre elles : n'y mettez pas des micros d'un
même plateau. Une source lue aussi par un groupe calé reste calée.

**Latence d'un bus** (carte du bus, Tranches et bus) : **aligné** — en phase avec le programme, la sortie attend
la latence de toute la console ; **minimal** — rien en sortie, mais les sources du bus attendent la plus lente
d'entre elles ; **direct** (aux et écoutes) — aucun calage : chaque source arrive avec la latence de son propre
chemin, une tranche à insert externe ne retarde plus les autres (retours casque, ear-monitor). Le bus n'a plus un
seul chiffre : l'onglet **Latences** donne la plus rapide et la plus lente, puis chaque source. Risque : une même
tranche qui atteint le bus direct par deux chemins de latences différentes (départ direct + tranche de retour,
deux départs à deux prises) sonne en filtre en peigne — la carte du bus et l'onglet Latences le signalent. Dans
une écoute directe, écouter ensemble une tranche et le groupe qui la porte produit le même effet. Comme toute
latence, c'est une modification de structure (saut de latence confirmé), jamais un réglage de macro.

**Latence de base** (Réglages › Latences, **Changer…**) : chaque sortie paie un bloc plus une marge de lecture,
avant tout traitement. Ce sont deux **attentes** : le bloc (la console accumule un paquet d'échantillons avant de
le calculer) et la marge (le temps laissé aux sources pour écrire) ; le tableau des sorties les montre en colonnes
séparées, **Bloc** et **Marge**. Le **temps de calcul**, mesuré en direct et affiché à part, n'ajoute rien : il se
fait pendant que le bloc suivant s'accumule et doit seulement tenir dans sa durée (il est signalé s'il la dépasse).
Le moteur calcule au plus finement par blocs de 0,33 ms et accepte une marge de 0,33 ms, soit 0,67 ms ; les
préréglages laissent plus de marge pour attendre les sources. Cinq préréglages :

| Préréglage | Bloc | Marge | Total | Pour |
|---|---|---|---|---|
| **Très large** | 10 ms | 5 ms | 15 ms | console très chargée en plugins tiers |
| **Large** | 5 ms | 3 ms | 8 ms | une source calée d'une version antérieure ; peu de calcul (24 % du cœur mesuré pour 34 tranches et 3 plugins) |
| **Standard** (défaut) | 2 ms | 2 ms | 4 ms | tous les cas, cœur partagé compris (35 % du cœur mesuré, même console) |
| **Réduite** | 1 ms | 1,5 ms | 2,5 ms | cœur **dédié** (20 % du cœur mesuré pour 34 tranches) ; sur un cœur partagé, des blocs arrivent en retard |
| **Faible latence** | 0,33 ms | 1,5 ms | 1,8 ms | cœur dédié d'un nœud à noyau temps réel, ou cœur isolé ; un plugin tiers n'a que 133 µs par bloc |

Une console dont le bloc et la marge ne correspondent à aucun préréglage affiche **Réglage personnalisé**.
Une marge courte ne convient qu'aux sources calées qui écrivent à
l'heure : 2110, micros, consoles de cette version. Le cartouchier, les lecteurs et les retours ne comptent pas :
rangés dans un groupe **au fil de l'eau** (voir « Groupes de calage »), ils sont lus quand ils arrivent et
n'imposent rien à la marge ; une capture SDI qui doit rester en phase va dans un groupe calé, avec son délai. L'onglet signale en direct, depuis le changement, les
blocs en retard (bloc trop petit pour le cœur) et les lectures à sec (source trop lente pour la marge). Modification
de structure : chaque sortie saute de la différence, confirmation demandée.

### VCA, mixage automatique, audio suit la vidéo

- **VCA** : groupes de commande sans signal, en colonnes à gauche de la vue Console. **VCA n** déploie ses
  seuls membres. Un repère ivoire sur le fader de chaque membre montre son niveau réel ; le fader du membre ne
  bouge pas. Le PFL d'un VCA écoute tous ses membres. **Mute Safe** (pied de la fiche de la tranche, à côté du MUTE) : le mute d'un VCA ne
  coupe jamais cette tranche.
  Une tranche, un groupe ou un aux peut appartenir à **plusieurs VCA** ; un VCA peut lui-même être dans d'autres VCA
  (sans boucle, trois niveaux au plus). Le niveau appliqué est la **somme en dB** de tous ses VCA et de leurs
  parents, chacun compté **une seule fois** (un parent commun à deux VCA de la tranche ne compte qu'une fois) ; un
  seul de ces VCA coupé coupe la tranche (sauf Mute Safe), un seul à −∞ la ferme. Affecter : rangée **VCA** des vues
  Standard et Vue d'ensemble (un toucher ouvre les cases à cocher, « aucun » les vide), onglet **VCA** de la fiche
  (avec le niveau et le mute de chaque VCA coché), cartes et sélection multiple de Configuration, **AFFECTER À UN
  VCA** de la sélection multiple (un VCA de plus pour tous, ou retiré de tous s'ils y sont déjà). Droit de
  configurer la console.
- **Mixage automatique** (Tranches et bus → Bus → **+ Automix**) : le gain se partage entre les micros du
  groupe selon qui parle ; un seul qui parle est à 0 dB, deux à égalité à −3 dB, le bruit de fond ne monte pas.
  Deux **lois** : **Partage pur** (défaut d'un groupe neuf) — chaque micro reçoit en continu sa part du gain total
  en proportion de sa part du niveau total, sans aucun seuil ni réglage de temps (attaque 3 ms, relâche 100 ms,
  fixes) ; **À seuil** — la loi d'origine (seuil, attaque, relâche), que gardent les groupes créés avant 0.4.141.
  **Plage** = atténuation maximale d'un micro. **Maintien du dernier micro** : pendant un silence, le dernier
  partage tient. **Protection d'ambiance** (partage pur) : une référence suit le fond de la salle (plancher de bruit
  de chaque micro, appris en quelques secondes) et prend part au partage ; un fond stable — climatisation, musique —
  baisse tous les micros ensemble au lieu d'en ouvrir un ; **Référence** dit de combien. Une tranche rejoint un
  groupe, et reçoit son **Poids** (priorité d'un micro) et son **Rôle** — **Auto** (dans le partage), **Plein**
  (gain plein, hors partage), **Coupé** (coupé par l'automix) —, dans sa fiche, section **DYN**. Tout se règle en
  direct et depuis les macros. À côté du vumètre de chaque membre, une barre **rose** montre le gain que l'automix
  lui donne : pleine = 0 dB (toute sa part), vide = la plage atteinte (vue Console, vue classique, synoptique).
  Témoin « AUTO −n » sous le nom.
- **Audio suit la vidéo** (**Suit la vidéo**, section **AFV** de la fiche d'une tranche, d'un groupe ou d'un
  aux) : la tranche s'ouvre quand sa **source vidéo** passe à l'antenne — son **tally**, sur le **niveau de tally**
  choisi — et se referme quand elle la quitte. Le fader ne bouge jamais : un **capot fantôme** en pointillés montre
  le niveau réellement appliqué et descend pendant la fermeture (caché quand la tranche est ouverte). Sur une surface
  de contrôle, le fader motorisé suit ce niveau réel (réglage de la surface, AFV par défaut) ; le bouger tient l'AFV
  ouverte tant qu'il est tenu (aide de l'orchestrateur, « Surfaces de contrôle »). La source vidéo suivie est celle que la page
  **Libellés** lie au flux audio de l'entrée de la tranche (« Source vidéo suivie : … (liée dans Libellés) ») ; sinon,
  **Suivre une source vidéo…** la choisit dans la liste, par libellé (plusieurs possibles : ouverte si l'une est à
  l'antenne). Le choix des sources et du niveau demande le droit de configurer la console.
  **Transition** : début et durée d'**ouverture** (source entrante) et de **fermeture** (source sortante), comptés
  depuis la coupe, niveau fermé et **forme des courbes** (classique, linéaire, puissance constante, courbe en S) ;
  préréglages Simultané, Ouvrir puis fermer, Fermer puis ouvrir, Coupe sèche. Le graphique montre les deux courbes
  et signale un trou ou un chevauchement. Un début avant la coupe (temps négatif) n'a de sens qu'en mode « au
  programme et en préparation » (la source s'ouvre dès qu'elle passe en préparation) ; en « au programme », il
  compte 0. Celle de la console par défaut, ou **Transition propre** dans la fiche. Réglages à chaud (macros).
  **Réglages › Suivi vidéo (AFV)** : toutes les tranches en tableau (suit ou non, source vidéo suivie, niveau de
  tally, ouverte / fermée, lien vers la fiche), avec recherche et filtre ; les règles générales (en service, ouvrir
  aussi en préparation), le **niveau de tally** par défaut (un niveau de l'orchestrateur : contrôleur broadcast en
  TSL, IS-07, nos mélangeurs qui émettent ; ou la lecture directe des mélangeurs vidéo) et la **transition** de la
  console. Lecture seule sans le droit de configurer la console.

## Écoute

### Monitorings

Réglages › **Monitoring**. Une console a un monitoring par défaut, et autant d'autres qu'on veut.

- **Créer le mien** crée un monitoring à votre nom ; il vous est **attribué automatiquement** et vous le
  retrouvez sur tout écran.
- Chaque monitoring a ses PFL, son **Mode**, son **Repli (sans PFL)** (un bus, ou une source externe), ses
  contrôles (niveau, atténuation, mono, cut), son flux de sortie et ses **Sources externes** (off-air, PGM
  d'une autre régie…, patchées dans la grille).
- **Mode** : **AUTO · PFL tranches, AFL bus** (logique d'une console de diffusion), PFL ou AFL.
- **PFL un par un** par défaut : en activer un éteint les autres du même monitoring. Les gestes de groupe
  (sélection multiple, VCA) écoutent tout le groupe. **PFL cumulatifs** : les PFL s'additionnent (préférence
  de l'opérateur).
- Avec des zones, on n'écoute que les tranches de ses zones.

### Écouter dans le navigateur

Le casque de la barre, ou **Écouter** dans Réglages › Monitoring. **Transport** : **Non compressé**
(~1,5 Mbit/s, latence minimale) ou **Opus (WebRTC)** (~100 kbit/s, environ 60 ms de plus, pour une liaison
faible ; demande la passerelle WebRTC avec son relais d'écoute). L'écoute reste active après un rechargement
de la page ou un changement de menu.

### Ordre

**Créer l'ordre**, puis sa source : un flux MXL, ou le micro du navigateur (**Armer le micro** ; demande
l'interface en HTTPS). **ORDRE à tous**, **Talk verrouillé**, **Atténuation programme**. Un bouton **ORDRE**
existe aussi sur chaque retour N-1.

## Mesure

- **Vu-mètres** sur chaque tranche et chaque bus ; sur un bus stéréo, la **Corrélation**.
- **Historique du niveau**, gardé par la console (il survit au rechargement de la page) : 60 secondes en
  détail et 10 minutes résumées. Graphique dans la fiche, rangée **Historique du niveau** dans la vue
  d'ensemble, grand graphique en popup (1 min / 10 min), encart d'écoute du synoptique.
- **Saturations** : une crête à 0 dBFS ou plus allume l'alerte **CLIP · n** dans la barre et le témoin du
  vu-mètre. Un toucher liste les éléments saturés (il y a combien de temps, crête maximale) et permet
  d'**Acquitter**. Réglages › Affichage → **Témoin de saturation** : retenu **Quelques secondes** (durée
  réglable, 3 s par défaut) ou **Jusqu'à acquittement**. Aucune saturation brève n'est perdue.
- **Journal des saturations** : Réglages › **Journaux**, 24 heures glissantes, avec date et heure précises,
  crête et durée de chaque événement.
- **Sonie (R128)** : sur chaque master, en vue classique, la sonie momentanée (LUFS M) et la mesure intégrée :
  **INT** la démarre ou l'arrête, ↺ la remet à zéro. La mesure intégrée ne tourne jamais en continu.

## Mémoires

### Scènes

Le bouton **Scènes** de la barre ouvre la conduite. Une scène retient les **valeurs** de la console : faders,
mutes, pans, trims, départs, affectations, EQ, dynamiques, filtres, générateur, VCA, choix d'entrée A/B,
bypass, réglages des plugins, libellés, couleurs. Le rappel se fait en direct, sans recompiler ni sauter de
latence.

- **Enregistrer…** : numéro (1, 2, 2.5…), nom, **Fondu (s)** (0 = coupe franche), moment de bascule des
  **Commutateurs (mutes, A/B…)** : à la fin ou au début du fondu.
- **Précédente** / **Suivante**, ou un toucher sur une scène pour la rappeler. Pendant un fondu, un fader
  touché est laissé à la main.
- Une affectation qui exigerait un départ absent est signalée, jamais créée.
- **Zones** : un opérateur limité à ses zones n'enregistre et ne rappelle que son périmètre ; un rappel
  partiel est signalé.

### Protection au rappel

- **Protections au rappel (communes)** : une tranche, un bus ou un VCA protégé ne bouge pas au rappel, quel
  que soit l'opérateur. En entier (**Tout**) ou par outil (le fader du présentateur reste, son EQ suit).
  Badge **SAFE** sur la colonne. Modifier les protections demande le droit de configurer la console.
- **Protéger en plus pour ce rappel** : une protection ponctuelle, pour le prochain rappel seulement.

### Shows

Réglages › **Shows**. Un show est la console **entière** (tranches, bus, patch, routage, plugins, zones et
conduite de scènes), réutilisable d'une émission à l'autre et sur une autre console.

- **Enregistrer la console** sous un nom.
- **Charger…** affiche d'abord un rapport (latences qui bougent, flux d'entrée absents de ce plateau, zones
  sans attribution), puis **Charger hors antenne** : charger un show recompile la console. Options
  **Débrancher les flux absents** et **Rattacher les sorties rebouclées à cette console**.
- **Exporter** / **Importer un fichier…** (JSON). Un show écrit par une version plus récente de la console
  est refusé.
- Droit de configurer la console ; jamais par macro.

### Mémoires d'outil, copier et coller

Dans chaque outil (popup ou fiche), une rangée compacte :

- des **pastilles** : vos favorites d'abord, puis les dernières rappelées (8 au plus). Un toucher rappelle ;
- **Toutes…** : la liste complète (recherche, bibliothèque, auteur, date, dossier, étiquettes, nombre de
  rappels, favori), **Appliquer sur** plusieurs tranches, **Enregistrer l'outil…**, renommer, supprimer ;
- **Copier** / **Coller** : un presse-papier personnel, valable sur toutes les consoles.

Deux bibliothèques : **La mienne** (vous suit sur toutes les consoles) et la **Commune** (écrire dedans demande
le droit de configurer la console).

Coller sur un outil d'une autre forme se fait **au mieux** : la console montre d'abord « Avant de coller : ce
que cela va faire » (ce qui passe, ce qui reste tel quel, ce qui est ignoré, les valeurs bornées), puis
**Coller quand même**. Deux familles d'outils différentes sont refusées. Une latence n'est jamais changée à
chaud. L'état interne d'un plugin se charge à part (**Charger aussi l'état interne**, qui recompile la
console).

### Couleur des tranches et des bus

Sur la carte de la tranche ou du bus (Tranches et bus), **Couleur** : une palette fermée (Aucune, Rouge,
Orange, Jaune, Vert, Cyan, Bleu, Violet, Rose, Gris). Réglage à chaud, rappelé par les scènes.

### Bibliothèques

Réglages › **Bibliothèques** : tout ce que la console garde, au même endroit — mémoires d'outils, scènes,
shows, répartitions, vues des tranches.

- Favoris (les vôtres, remontés en tête partout), **Classer…** (dossier, étiquettes), tri (nom, date, auteur,
  dernière utilisation, nombre d'utilisations).
- Mémoires d'outils : **Exporter les miennes** / **Importer dans les miennes…** (et de même pour la commune),
  **Partager…** à tous (passe dans la commune) ou à des utilisateurs et des groupes ; elles apparaissent chez
  eux dans **Partagées avec moi**.

## Exploitation à plusieurs

### Zones et droits

Le bouton **Zones** ouvre leur gestion. Sans attribution, tout le monde opère tout. Un opérateur à qui l'on
attribue une zone (**Créer la zone**, ses **Tranches et bus**, puis **Attribuer** à un utilisateur ou un
groupe) est limité à ses zones. Modifier la forme de la console demande le droit de la configurer.

### Répartitions personnalisées

Une répartition présente les tranches, bus et VCA dans l'ordre voulu, par pages. Ce qui n'est rangé nulle
part tombe dans la page **Reste**.

- **Construire** : vue Tranches et bus → **Répartitions personnalisées**. Toutes les tranches, bus et VCA en
  miniatures (un badge dit sur quelles pages elles sont placées), et à côté l'éditeur : **Nouvelle**,
  **Renommer**, supprimer, **Tranches par page**, vue des tranches, master (fader fixe : un élément ou
  **Mon monitoring**), pages.
- **Glisser** une miniature sur un emplacement (une sélection multiple remplit les suivants), un emplacement
  sur un autre (déplacement, ou échange s'il est occupé), ou hors des pages pour le retirer. Au doigt : appui
  long, ou toucher puis toucher. Les **emplacements vides** sont permis : un retrait laisse la case vide.
  **Remplir la page avec la sélection**, **Vider la page**.
- Chaque geste est enregistré aussitôt, avec **Annuler** pendant quelques secondes.
- **Partager…** (menu « ⋯ » de l'éditeur) : à tous les opérateurs de la console (droit de configurer), ou à
  des utilisateurs et des groupes précis. Chez eux, elle apparaît « partagée par » son auteur : affichable et
  copiable (**Copier dans les miennes**), pas modifiable.
- **Afficher** : menu **Vue à l'écran** de la vue Console, ou Réglages › Affichage. Le choix est retenu par le
  serveur et vous suit sur tout écran, sauf si vous cochez **Propre à cet écran**. Une répartition supprimée
  ou vide ramène à toute la console.

### Monitoring de l'opérateur

Réglages › **Opérateurs** (réservé à qui attribue les droits) : attribuer un monitoring à chaque opérateur et
désigner celui de la console. L'opérateur bascule entre le sien et celui de la console, rien d'autre, et
retrouve son choix sur tout écran.

### Journal d'exploitation

L'orchestrateur note qui a fait quoi sur la console (opérateur, macro, automatisme), avec l'heure : page
Monitoring → **Journal d'exploitation**, ou le bouton « Journal d'exploitation de cette instance » en tête de
la page de la console.

- **Noté** : mutes, réglages discrets (départ marche / arrêt, bypass, inversion de phase, mode, entrée active,
  générateur, audio suit la vidéo, mute de VCA…), modifications de structure, scènes (rappel, enregistrement,
  modification, suppression) et protections. Plus les événements de la console : démarrage, temps réel
  refusé, blocs audio en retard, flux d'entrée perdu ou retrouvé, saturations.
- **Jamais noté** : les gestes continus (fader, pan, trim, niveaux, EQ, dynamiques), le PFL, l'ordre, l'état
  interne d'un plugin.

## Cartouchier dans la console

- **Décompte sur la tranche** : une tranche alimentée par un cartouchier affiche, dans la rangée **Source en
  cours**, le titre, le temps restant au dixième (en couleur d'alerte sous le seuil du cartouchier), et
  **INTRO** / **FIN** avec leur propre décompte. La rangée n'apparaît que si une prise est alimentée ainsi.
- **Fader start** : carte de la tranche (Tranches et bus) → **Lier à un lecteur…** : producteur, lecteur, et
  **À la fermeture** arrêt, pause ou rien ; **Créer le lien**. Ouvrir le fader lance le lecteur. Badge **FS**
  sur la tranche ; **Retirer le lien** au même endroit. Le lien demande le rôle éditeur du projet, et que la
  console et le lecteur soient dans un même projet.
- **Panneau** : le bouton **Cartouchier** de la barre monte l'interface du cartouchier lui-même. Il apparaît
  dès qu'un cartouchier alimente une prise ; Réglages › **Cartouchier** permet d'en proposer d'autres.

## Macros et pilotage

Les macros et déclencheurs de l'orchestrateur pilotent la console.

- **Actions** : rappeler une scène, scène suivante, scène précédente ; poser ou ôter une protection au
  rappel ; couper ou rétablir une tranche ou un bus ; mode d'écoute ; PFL dans un monitoring (poser,
  retirer) ; point de mesure des vu-mètres ; démarrer, arrêter, remettre à zéro la sonie intégrée ; annoncer
  une tranche ou un bus (voix de synthèse) et couper l'annonce ; rappeler une mémoire d'outil de la
  bibliothèque commune (même forme d'outil seulement).
- **Paramètres** : l'arbre des paramètres donne chaque réglage continu des tranches et des bus (fader, pan,
  trim, filtre, EQ, dynamiques, départs, couleur, PFL…), les VCA, le mixage automatique, l'audio qui suit la
  vidéo, et les réglages des plugins chargés.
- **Jamais par macro** : charger un show.

Ember+ publie l'emplacement de la console comme celui de tout conteneur ; il ne pilote pas ses réglages.
Les surfaces de contrôle physiques passent par un service séparé de l'orchestrateur ; l'option **Celle de
ma surface** reste grisée tant qu'aucune surface ne vous est rattachée.

## Page Réglages

- **Monitoring** : choix du monitoring, **Créer le mien**, mode, PFL cumulatifs, repli, sources externes,
  écoute dans le navigateur, ordre.
- **Affichage** : vue à l'écran, réglage au toucher, noms des rangées, **Vues des tranches…**, témoin de
  saturation.
- **Répartitions** : la liste des vôtres et des partagées ; **Modifier dans Tranches et bus**.
- **Scènes** : réglages par défaut d'une nouvelle scène, protections au rappel communes.
- **Shows** : enregistrer, charger, exporter, importer la console entière.
- **Bibliothèques** : favoris, dossiers, étiquettes, tri, export et partage de tout ce que la console garde.
- **Cartouchier** : les cartouchiers proposés dans le panneau.
- **Opérateurs** (réservé à qui attribue les droits) : monitoring de chaque opérateur.
- **Suivi vidéo (AFV)** : toutes les tranches qui peuvent suivre la vidéo, les règles générales, le niveau de tally et la transition.
- **Journaux** : saturations des 24 dernières heures.

## Bon à savoir

- Une entrée absente ou en retard donne du silence pour la tranche et incrémente son compteur ; rien ne
  bloque.
- Le noyau de traitement exige un processeur récent (AVX2). Sinon, la console refuse de démarrer et dit
  pourquoi.
