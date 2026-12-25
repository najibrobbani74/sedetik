# Vendored channel contract

`channel.wasm` is built, without changes, from
[stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel)
at commit `25dea1b303495a7a4184af7605bbb7671ff08da6` (Apache-2.0, see `LICENSE`).
Upstream states that the contract has **not been audited**.

    RUSTUP_TOOLCHAIN=1.100.0 stellar contract build --package channel

Built with Stellar CLI 30.0.1. SHA-256: `89e71f97325083333678bc8becf662d40a23340b0f675500fc419a5fbbb9f350`.
The router checks this hash at compile time. Local build paths can change the
hash, so a rebuild on another machine may not match byte for byte.
