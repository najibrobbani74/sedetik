//! # Sedetik router
//!
//! Opens one payment channel per trial lesson and makes sure the tutor is paid
//! for every second the student signed for, even if the tutor is offline.
//!
//! The router is the *recipient* of each channel, so it is the only address
//! that can withdraw from it, and it forwards every withdrawal to the tutor
//! recorded when the lesson was opened. It has no admin and cannot be upgraded.
//!
//! | Function | Who can call it | Effect |
//! |---|---|---|
//! | `set_tutor` | tutor | Publish a rate and a closing key |
//! | `open` | student | Lock a deposit in a new channel |
//! | `settle` | anyone | Pay the tutor up to a voucher, keep the lesson open |
//! | `close` | anyone holding both signatures | Pay the tutor, refund the student |
//!
//! ## Why `close` needs two signatures
//!
//! Vouchers are cumulative and the student holds the key that signs them. If a
//! voucher alone could close a lesson, the student could close with the voucher
//! for second 1 and take back the rest. So closing also needs the tutor's
//! closing key to sign the final amount. `settle` needs no such protection:
//! an old voucher pays nothing, and a newer one can only pay the tutor more.
//!
//! ## If the tutor disappears
//!
//! The student calls `close_start` on the channel itself, waits
//! `refund_window` ledgers, then calls `refund`. During that window anyone
//! can still `settle` the highest voucher. After it, unsettled vouchers may
//! become worthless, so lessons must be shorter than the window.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, symbol_short, token,
    xdr::ToXdr, Address, Bytes, BytesN, ContractExecutable, Env, Symbol,
};

/// The unmodified upstream channel contract. See `vendor/one-way-channel`.
pub mod channel {
    soroban_sdk::contractimport!(
        file = "../../vendor/one-way-channel/channel.wasm",
        sha256 = "89e71f97325083333678bc8becf662d40a23340b0f675500fc419a5fbbb9f350"
    );
}

/// Storage lifetime added whenever an entry is used: 30 days of 5s ledgers.
const TTL: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// The rate must be positive.
    InvalidRate = 1,
    /// The deposit must cover at least one second.
    DepositTooSmall = 2,
    /// This address never called `set_tutor`.
    UnknownTutor = 3,
    /// The tutor's rate is not the one the student agreed to.
    RateChanged = 4,
    /// The channel was not opened by this router.
    UnknownLesson = 5,
    /// The lesson was already closed.
    LessonClosed = 6,
    /// The refund window must be positive.
    InvalidWindow = 7,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Tutor {
    /// Price per second, in the token's smallest unit.
    pub rate: i128,
    /// ed25519 key the tutor's browser uses to approve final amounts.
    pub close_key: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Lesson {
    pub tutor: Address,
    pub student: Address,
    /// Price per second, fixed when the lesson was opened.
    pub rate: i128,
    pub closed: bool,
}

#[contracttype]
enum Key {
    Token,
    ChannelWasm,
    RefundWindow,
    Tutor(Address),
    Lesson(Address),
}

/// What the tutor signs to approve closing. The router address and domain keep
/// it from being confused with a voucher or replayed on another router.
#[contracttype]
struct CloseApproval {
    amount: i128,
    channel: Address,
    domain: Symbol,
    network: BytesN<32>,
    router: Address,
}

/// Binds a channel address to its student so nobody else can claim the salt.
#[contracttype]
struct Salt(Address, BytesN<32>);

#[contractevent]
pub struct TutorSet {
    #[topic]
    pub tutor: Address,
    pub rate: i128,
    pub close_key: BytesN<32>,
}

#[contractevent]
pub struct LessonOpened {
    #[topic]
    pub tutor: Address,
    #[topic]
    pub student: Address,
    pub channel: Address,
    pub rate: i128,
    pub deposit: i128,
}

#[contractevent]
pub struct TutorPaid {
    #[topic]
    pub tutor: Address,
    #[topic]
    pub channel: Address,
    pub amount: i128,
}

#[contractevent]
pub struct LessonClosed {
    #[topic]
    pub channel: Address,
    /// Total paid to the tutor over the whole lesson.
    pub total: i128,
}

#[contract]
pub struct Router;

#[contractimpl]
impl Router {
    /// - `token`: the only token lessons can be paid in.
    /// - `channel_wasm`: hash of the uploaded channel contract.
    /// - `refund_window`: ledgers a student waits to refund without the tutor.
    pub fn __constructor(
        env: Env,
        token: Address,
        channel_wasm: BytesN<32>,
        refund_window: u32,
    ) -> Result<(), Error> {
        if refund_window == 0 {
            return Err(Error::InvalidWindow);
        }
        let store = env.storage().instance();
        store.set(&Key::Token, &token);
        store.set(&Key::ChannelWasm, &channel_wasm);
        store.set(&Key::RefundWindow, &refund_window);
        Ok(())
    }

    /// Publish or replace a tutor's rate and closing key. A new rate only
    /// affects new lessons; a new key takes effect immediately, so a tutor who
    /// loses a device can revoke it.
    pub fn set_tutor(
        env: Env,
        tutor: Address,
        rate: i128,
        close_key: BytesN<32>,
    ) -> Result<(), Error> {
        tutor.require_auth();
        if rate <= 0 {
            return Err(Error::InvalidRate);
        }
        let key = Key::Tutor(tutor.clone());
        let record = Tutor { rate, close_key };
        env.storage().persistent().set(&key, &record);
        env.storage().persistent().extend_ttl(&key, TTL, TTL);
        TutorSet { tutor, rate, close_key: record.close_key }.publish(&env);
        Ok(())
    }

    /// Lock `deposit` in a new channel and return the channel's address.
    /// `rate` is what the student was shown; it must match the tutor's rate.
    pub fn open(
        env: Env,
        student: Address,
        tutor: Address,
        voucher_key: BytesN<32>,
        rate: i128,
        deposit: i128,
        salt: BytesN<32>,
    ) -> Result<Address, Error> {
        student.require_auth();
        if Self::tutor(env.clone(), tutor.clone())?.rate != rate {
            return Err(Error::RateChanged);
        }
        if deposit < rate {
            return Err(Error::DepositTooSmall);
        }

        let store = env.storage().instance();
        let wasm: BytesN<32> = store.get(&Key::ChannelWasm).unwrap();
        let window: u32 = store.get(&Key::RefundWindow).unwrap();
        store.extend_ttl(TTL, TTL);

        let salt = env.crypto().sha256(&Salt(student.clone(), salt).to_xdr(&env));
        let channel = env.deployer().with_current_contract(salt).deploy_contract(
            ContractExecutable::Wasm(wasm),
            (
                Self::token(env.clone()),
                student.clone(),
                voucher_key,
                env.current_contract_address(),
                deposit,
                window,
            ),
        );
        env.deployer().extend_ttl(channel.clone(), TTL, TTL);

        let lesson = Lesson { tutor: tutor.clone(), student: student.clone(), rate, closed: false };
        Self::save(&env, &channel, &lesson);
        LessonOpened { tutor, student, channel: channel.clone(), rate, deposit }.publish(&env);
        Ok(channel)
    }

    /// Pay the tutor everything the voucher covers that was not paid before.
    /// Returns the amount paid now, which is 0 for an old voucher.
    pub fn settle(
        env: Env,
        channel: Address,
        amount: i128,
        voucher: BytesN<64>,
    ) -> Result<i128, Error> {
        let lesson = Self::lesson(env.clone(), channel.clone())?;
        Ok(Self::pay(&env, &channel, &lesson, |c| c.settle(&amount, &voucher)))
    }

    /// Pay the tutor and refund the rest to the student right away. Needs the
    /// student's voucher and the tutor's approval, both for the same `amount`.
    /// Returns the amount paid now.
    pub fn close(
        env: Env,
        channel: Address,
        amount: i128,
        voucher: BytesN<64>,
        approval: BytesN<64>,
    ) -> Result<i128, Error> {
        let mut lesson = Self::lesson(env.clone(), channel.clone())?;
        if lesson.closed {
            return Err(Error::LessonClosed);
        }
        let tutor = Self::tutor(env.clone(), lesson.tutor.clone())?;
        let message = Self::close_message(env.clone(), channel.clone(), amount);
        env.crypto().ed25519_verify(&tutor.close_key, &message, &approval);

        lesson.closed = true;
        Self::save(&env, &channel, &lesson);
        let paid = Self::pay(&env, &channel, &lesson, |c| c.close(&amount, &voucher));
        let total = channel::Client::new(&env, &channel).withdrawn();
        LessonClosed { channel, total }.publish(&env);
        Ok(paid)
    }

    /// The exact bytes a tutor signs to approve closing at `amount`.
    pub fn close_message(env: Env, channel: Address, amount: i128) -> Bytes {
        CloseApproval {
            amount,
            channel,
            domain: symbol_short!("sdtkclose"),
            network: env.ledger().network_id(),
            router: env.current_contract_address(),
        }
        .to_xdr(&env)
    }

    pub fn tutor(env: Env, tutor: Address) -> Result<Tutor, Error> {
        env.storage().persistent().get(&Key::Tutor(tutor)).ok_or(Error::UnknownTutor)
    }

    pub fn lesson(env: Env, channel: Address) -> Result<Lesson, Error> {
        env.storage().persistent().get(&Key::Lesson(channel)).ok_or(Error::UnknownLesson)
    }

    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&Key::Token).unwrap()
    }

    pub fn refund_window(env: Env) -> u32 {
        env.storage().instance().get(&Key::RefundWindow).unwrap()
    }
}

impl Router {
    fn save(env: &Env, channel: &Address, lesson: &Lesson) {
        let key = Key::Lesson(channel.clone());
        env.storage().persistent().set(&key, lesson);
        env.storage().persistent().extend_ttl(&key, TTL, TTL);
    }

    /// Run a withdrawal and forward exactly what arrived. Measuring the balance
    /// means tokens sent here by mistake are never paid to an unrelated tutor.
    fn pay(
        env: &Env,
        channel: &Address,
        lesson: &Lesson,
        withdraw: impl FnOnce(&channel::Client),
    ) -> i128 {
        let router = env.current_contract_address();
        let token = token::Client::new(env, &Self::token(env.clone()));
        let before = token.balance(&router);
        withdraw(&channel::Client::new(env, channel));
        let amount = token.balance(&router) - before;
        if amount > 0 {
            token.transfer(&router, &lesson.tutor, &amount);
            TutorPaid { tutor: lesson.tutor.clone(), channel: channel.clone(), amount }
                .publish(env);
        }
        amount
    }
}

#[cfg(test)]
mod test;
