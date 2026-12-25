# Sedetik

**Try a new tutor and pay only for the seconds you use. The tutor is paid from the first second.**

Sedetik is a link a language tutor can share for trial lessons. The student
locks a small deposit, talks, and hangs up whenever they like. The tutor
receives the used seconds and the student gets the rest back, on Stellar.

> **Status:** the contract works on testnet. The call app is not built yet.

## How the money moves

1. The tutor publishes a price per second and a closing key (`set_tutor`).
2. The student locks a deposit in a payment channel (`open`).
3. During the lesson the student's browser signs a growing total every second,
   off-chain. The latest signature replaces all earlier ones.
4. At the end both browsers sign the same total. Anyone can submit it (`close`):
   the tutor is paid and the student is refunded in one transaction.

| If this happens | Then |
|---|---|
| The tutor goes offline | Anyone can submit the latest voucher (`settle`). The money can only go to the tutor. |
| The student submits an old voucher to get more back | Rejected: closing needs the tutor's signature on that exact total. |
| The tutor never signs the close | The student starts a refund alone and waits 720 ledgers (about an hour at 5 s each). |

The [router](contracts/router/src/lib.rs) is our contract. It has no admin and
cannot be upgraded. It uses the unmodified
[one-way-channel](vendor/one-way-channel/README.md) contract to hold deposits.

## Run it

Needs Rust with the `wasm32v1-none` target, Stellar CLI 30, Node 22+ and pnpm.

    cargo test            # contract tests, using the real channel wasm
    pnpm install
    pnpm contract:build
    pnpm testnet          # deploys a new router and runs a full lesson on testnet

The last testnet run, with contract addresses and transaction hashes, is in
[deployments/testnet.json](deployments/testnet.json).

## Known limits

- Neither the router nor the channel contract has been audited. Testnet only.
- Lessons must be shorter than the refund window, and someone must submit the
  latest voucher before the window ends. Otherwise the student can take back
  money the tutor earned.
- The contract proves what the student signed, not what was said in the call.
- The deployment currently uses testnet XLM, not USDC.
