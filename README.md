# Sedetik

**Try a new tutor and pay only for the seconds you use. The tutor is paid from the first second.**

Sedetik is a link a language tutor can share for trial lessons. The student
locks a small deposit, talks, and hangs up whenever they like. The tutor
receives the used seconds and the student gets the rest back, on Stellar.

> **Status:** the contract, the metering server and a demo tutor work together on
> testnet. The browser app is not built yet.

## How the money moves

1. The tutor publishes a price per second and a closing key (`set_tutor`).
2. The student locks a deposit in a payment channel (`open`).
3. The student's device signs a growing total, off-chain, once for every full
   second of tutor audio that arrived. No audio, no signature.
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

## What is where

| Part | Job |
|---|---|
| [contracts/router](contracts/router/src/lib.rs) | Opens lessons, pays tutors, refunds students |
| [packages/protocol](packages/protocol/src) | Signing, the student's payer, the tutor's own record, and the client used by people and bots |
| [apps/server](apps/server/src) | Relays audio while it is paid for, stores vouchers, submits payouts |

The server relays audio over a WebSocket, so it can stop at an exact frame when
payment stops. An unpaid student hears at most three seconds. The server cannot
take the deposit: it holds no key that can sign a voucher or a closing approval.
The demo tutor is a [recording](apps/server/assets/demo-tutor.txt) made with a
synthetic voice, and it uses the same client as a person would.

## Run it

Needs Node 22.18+ and pnpm. For the contract also Rust with the
`wasm32v1-none` target and Stellar CLI 30.

    pnpm install
    pnpm start             # server and demo tutor on testnet, no configuration
    pnpm test              # signing, metering and whole lessons over real sockets
    pnpm testnet:lesson    # two real lessons on testnet, checks every balance

    cargo test             # contract tests, using the real channel wasm
    pnpm contract:build
    pnpm testnet           # deploys a new router and tests it on testnet

The last testnet run, with contract addresses and transaction hashes, is in
[deployments/testnet.json](deployments/testnet.json).

## Known limits

- Neither the router nor the channel contract has been audited. Testnet only.
- Lessons must be shorter than the refund window, and someone must submit the
  latest voucher before the window ends. Otherwise the student can take back
  money the tutor earned.
- Reconnecting forgives up to three unpaid seconds, at most ten times per lesson.
- A tutor with a modified client can send silence and still be paid until the
  student hangs up. The student's device checks that audio arrives, not what it says.
- Audio is uncompressed (about 256 kbit/s each way) and travels over TCP, so a
  poor connection causes gaps.
- The contract proves what the student signed, not what was said in the call.
- The deployment currently uses testnet XLM, not USDC.
