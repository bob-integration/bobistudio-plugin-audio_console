#!/bin/sh
# Construit l'hôte de plugins tiers livré avec le plugin : build/bobi_plugin_host (Rust, sans dépendance de
# crate — tout se compile hors ligne depuis host/). Lié dynamiquement à la glibc : construit sur Debian 13,
# il tourne dans bobi-compute (trixie). Exige cargo (rustup) sur la machine de build.
set -e
cd "$(dirname "$0")/.."
(cd host && cargo build --release --offline)
cp host/target/release/bobi_plugin_host build/bobi_plugin_host
echo "OK: build/bobi_plugin_host ($(wc -c < build/bobi_plugin_host) octets)"
