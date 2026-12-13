# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Hooks de l'orchestrateur pour la console audio (exécutés DANS l'orchestrateur, cf. app/plugins.py).

Un seul : `check_wired_params`, appelé par app/wiring_document.py quand un câble de la page Câbles est
écrit dans le document PERSISTÉ sans passer par le conteneur (console éteinte ou muette). Console en
marche, c'est sa propre validation de structure qui refuse (runtime.Console._check) ; ici on applique la
MÊME règle, sur le même modèle (src/console_model.py, bibliothèque pure, stdlib seule).
"""
import importlib.util
import os

_MODEL = None


def _model():
    global _MODEL
    if _MODEL is None:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "src", "console_model.py")
        spec = importlib.util.spec_from_file_location("audio_console_model_hooks", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _MODEL = mod
    return _MODEL


def check_wired_params(params, ctx):
    """Erreurs ({code, path, message, params, cycle}) que le document câblé ferait naître, [] sinon.
    Seules les boucles externes sont cherchées : le reste du document n'a pas changé (un câble ne touche
    qu'un flux de prise)."""
    doc = (params or {}).get("console")
    if not isinstance(doc, dict):
        return []
    cm = _model()
    return cm.external_loops(doc, cm.own_flows(doc, (ctx or {}).get("hostname") or ""))
