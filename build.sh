#!/usr/bin/env sh
# 編譯 Rust 核心為 WASM 並複製到 web/
set -e
cd "$(dirname "$0")/core"
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/webgit_core.wasm ../web/webgit_core.wasm
ls -l ../web/webgit_core.wasm
