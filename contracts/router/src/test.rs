//! These tests run the vendored channel wasm, not a mock, so they exercise the
//! same bytecode that is deployed.

use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, Bytes, BytesN, Env,
};

use crate::{channel, Error, Router, RouterClient};

const RATE: i128 = 1_000;
const DEPOSIT: i128 = 100_000;
const FUNDS: i128 = 1_000_000;
const WINDOW: u32 = 720;

struct Setup {
    env: Env,
    router: RouterClient<'static>,
    token: TokenClient<'static>,
    wasm: BytesN<32>,
    tutor: Address,
    student: Address,
    voucher_key: SigningKey,
    close_key: SigningKey,
}

fn sign(env: &Env, key: &SigningKey, message: &Bytes) -> BytesN<64> {
    let message = message.to_buffer::<512>();
    BytesN::from_array(env, &key.sign(message.as_slice()).to_bytes())
}

fn public(env: &Env, key: &SigningKey) -> BytesN<32> {
    BytesN::from_array(env, &key.verifying_key().to_bytes())
}

impl Setup {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        let asset = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
        let wasm = env.deployer().upload_contract_wasm(channel::WASM);
        let id = env.register(Router, (asset.clone(), wasm.clone(), WINDOW));
        let s = Setup {
            router: RouterClient::new(&env, &id),
            token: TokenClient::new(&env, &asset),
            wasm,
            tutor: Address::generate(&env),
            student: Address::generate(&env),
            voucher_key: SigningKey::from_bytes(&[1; 32]),
            close_key: SigningKey::from_bytes(&[2; 32]),
            env,
        };
        StellarAssetClient::new(&s.env, &asset).mint(&s.student, &FUNDS);
        s.router.set_tutor(&s.tutor, &RATE, &public(&s.env, &s.close_key));
        s
    }

    fn open_with(&self, salt: u8) -> Address {
        self.router.open(
            &self.student,
            &self.tutor,
            &public(&self.env, &self.voucher_key),
            &RATE,
            &DEPOSIT,
            &BytesN::from_array(&self.env, &[salt; 32]),
        )
    }

    /// Open a lesson, then drop every mocked authorization, so later calls
    /// succeed only if they really need no account signature.
    fn open(&self) -> Address {
        let channel = self.open_with(0);
        self.env.set_auths(&[]);
        channel
    }

    fn channel(&self, id: &Address) -> channel::Client<'static> {
        channel::Client::new(&self.env, id)
    }

    fn voucher(&self, id: &Address, amount: i128) -> BytesN<64> {
        sign(&self.env, &self.voucher_key, &self.channel(id).prepare_commitment(&amount))
    }

    fn approval(&self, id: &Address, amount: i128) -> BytesN<64> {
        sign(&self.env, &self.close_key, &self.router.close_message(id, &amount))
    }

    /// (tutor, student, channel, router) balances.
    fn balances(&self, id: &Address) -> (i128, i128, i128, i128) {
        let b = |a: &Address| self.token.balance(a);
        (b(&self.tutor), b(&self.student), b(id), b(&self.router.address))
    }
}

#[test]
fn open_locks_the_deposit_and_records_the_lesson() {
    let s = Setup::new();
    let id = s.open();
    assert_eq!(s.balances(&id), (0, FUNDS - DEPOSIT, DEPOSIT, 0));
    let lesson = s.router.lesson(&id);
    assert_eq!((lesson.tutor, lesson.student), (s.tutor.clone(), s.student.clone()));
    assert_eq!((lesson.rate, lesson.closed), (RATE, false));
    assert_eq!(s.channel(&id).to(), s.router.address);
    assert_eq!(s.channel(&id).refund_waiting_period(), WINDOW);
}

#[test]
fn open_requires_the_student() {
    let s = Setup::new();
    s.env.set_auths(&[]);
    let key = public(&s.env, &s.voucher_key);
    let salt = BytesN::from_array(&s.env, &[0; 32]);
    assert!(s.router.try_open(&s.student, &s.tutor, &key, &RATE, &DEPOSIT, &salt).is_err());
}

#[test]
fn open_rejects_bad_terms() {
    let s = Setup::new();
    let key = public(&s.env, &s.voucher_key);
    let salt = BytesN::from_array(&s.env, &[0; 32]);
    let open = |tutor: &Address, rate: i128, deposit: i128| {
        s.router.try_open(&s.student, tutor, &key, &rate, &deposit, &salt).unwrap_err().unwrap()
    };
    assert_eq!(open(&Address::generate(&s.env), RATE, DEPOSIT), Error::UnknownTutor);
    assert_eq!(open(&s.tutor, RATE - 1, DEPOSIT), Error::RateChanged);
    assert_eq!(open(&s.tutor, RATE, RATE - 1), Error::DepositTooSmall);
}

#[test]
fn set_tutor_requires_the_tutor_and_a_positive_rate() {
    let s = Setup::new();
    let key = public(&s.env, &s.close_key);
    for rate in [0, -1] {
        let error = s.router.try_set_tutor(&s.tutor, &rate, &key).unwrap_err().unwrap();
        assert_eq!(error, Error::InvalidRate);
    }
    s.env.set_auths(&[]);
    assert!(s.router.try_set_tutor(&s.tutor, &RATE, &key).is_err());
}

#[test]
fn anyone_can_settle_and_only_the_tutor_is_paid() {
    let s = Setup::new();
    let id = s.open();
    assert_eq!(s.router.settle(&id, &30_000, &s.voucher(&id, 30_000)), 30_000);
    assert_eq!(s.balances(&id), (30_000, FUNDS - DEPOSIT, 70_000, 0));
}

#[test]
fn settling_pays_only_the_difference() {
    let s = Setup::new();
    let id = s.open();
    s.router.settle(&id, &30_000, &s.voucher(&id, 30_000));
    assert_eq!(s.router.settle(&id, &45_000, &s.voucher(&id, 45_000)), 15_000);
    // The same voucher again, then an older one.
    assert_eq!(s.router.settle(&id, &45_000, &s.voucher(&id, 45_000)), 0);
    assert_eq!(s.router.settle(&id, &10_000, &s.voucher(&id, 10_000)), 0);
    assert_eq!(s.balances(&id), (45_000, FUNDS - DEPOSIT, 55_000, 0));
}

#[test]
fn close_pays_the_tutor_and_refunds_the_student() {
    let s = Setup::new();
    let id = s.open();
    let paid = s.router.close(&id, &37_000, &s.voucher(&id, 37_000), &s.approval(&id, 37_000));
    assert_eq!(paid, 37_000);
    assert_eq!(s.balances(&id), (37_000, FUNDS - 37_000, 0, 0));
    assert!(s.router.lesson(&id).closed);
}

#[test]
fn close_after_settle_pays_the_rest_once() {
    let s = Setup::new();
    let id = s.open();
    s.router.settle(&id, &20_000, &s.voucher(&id, 20_000));
    let (voucher, approval) = (s.voucher(&id, 50_000), s.approval(&id, 50_000));
    assert_eq!(s.router.close(&id, &50_000, &voucher, &approval), 30_000);
    let again = s.router.try_close(&id, &50_000, &voucher, &approval);
    assert_eq!(again.unwrap_err().unwrap(), Error::LessonClosed);
    assert_eq!(s.balances(&id), (50_000, FUNDS - 50_000, 0, 0));
}

#[test]
fn unused_lesson_can_be_closed_with_a_full_refund() {
    let s = Setup::new();
    let id = s.open();
    assert_eq!(s.router.close(&id, &0, &s.voucher(&id, 0), &s.approval(&id, 0)), 0);
    assert_eq!(s.balances(&id), (0, FUNDS, 0, 0));
}

/// The attack `close` is designed to stop: the student submits an early voucher
/// to get most of the deposit back after a long lesson.
#[test]
fn student_cannot_close_with_an_early_voucher() {
    let s = Setup::new();
    let id = s.open();
    let early = s.voucher(&id, RATE);
    let self_signed = sign(&s.env, &s.voucher_key, &s.router.close_message(&id, &RATE));
    let for_other_amount = s.approval(&id, 90_000);
    for approval in [&early, &self_signed, &for_other_amount] {
        assert!(s.router.try_close(&id, &RATE, &early, approval).is_err());
    }
    assert_eq!(s.router.settle(&id, &90_000, &s.voucher(&id, 90_000)), 90_000);
}

#[test]
fn tutor_cannot_take_more_than_the_student_signed() {
    let s = Setup::new();
    let id = s.open();
    let forged = sign(&s.env, &s.close_key, &s.channel(&id).prepare_commitment(&DEPOSIT));
    assert!(s.router.try_settle(&id, &DEPOSIT, &forged).is_err());
    assert!(s.router.try_settle(&id, &DEPOSIT, &s.voucher(&id, RATE)).is_err());
    assert!(s.router.try_close(&id, &DEPOSIT, &forged, &s.approval(&id, DEPOSIT)).is_err());
    assert_eq!(s.balances(&id), (0, FUNDS - DEPOSIT, DEPOSIT, 0));
}

#[test]
fn voucher_above_the_deposit_moves_nothing() {
    let s = Setup::new();
    let id = s.open();
    let amount = DEPOSIT + 1;
    assert!(s.router.try_settle(&id, &amount, &s.voucher(&id, amount)).is_err());
    assert_eq!(s.balances(&id), (0, FUNDS - DEPOSIT, DEPOSIT, 0));
}

#[test]
fn signatures_do_not_work_on_another_lesson() {
    let s = Setup::new();
    let first = s.open_with(1);
    let second = s.open_with(2);
    s.env.set_auths(&[]);
    let voucher = s.voucher(&first, 5_000);
    assert!(s.router.try_settle(&second, &5_000, &voucher).is_err());
    let (own, foreign) = (s.voucher(&second, 5_000), s.approval(&first, 5_000));
    assert!(s.router.try_close(&second, &5_000, &own, &foreign).is_err());
}

/// A channel that names the router as recipient but was deployed by someone
/// else has no recorded tutor, so the router must not touch it.
#[test]
fn foreign_channels_are_rejected() {
    let s = Setup::new();
    let key = public(&s.env, &s.voucher_key);
    let args = (
        s.token.address.clone(),
        s.student.clone(),
        key,
        s.router.address.clone(),
        DEPOSIT,
        WINDOW,
    );
    s.env.mock_all_auths_allowing_non_root_auth();
    let id = s.env.register(channel::WASM, args);
    s.env.set_auths(&[]);
    let voucher = s.voucher(&id, 5_000);
    let error = s.router.try_settle(&id, &5_000, &voucher).unwrap_err().unwrap();
    assert_eq!(error, Error::UnknownLesson);
    let error = s.router.try_close(&id, &5_000, &voucher, &s.approval(&id, 5_000));
    assert_eq!(error.unwrap_err().unwrap(), Error::UnknownLesson);
}

#[test]
fn stray_tokens_are_not_paid_out() {
    let s = Setup::new();
    s.token.transfer(&s.student, &s.router.address, &777);
    let id = s.open();
    s.router.settle(&id, &5_000, &s.voucher(&id, 5_000));
    assert_eq!(s.balances(&id), (5_000, FUNDS - DEPOSIT - 777, DEPOSIT - 5_000, 777));
}

#[test]
fn rate_change_does_not_touch_open_lessons() {
    let s = Setup::new();
    let id = s.open_with(0);
    s.router.set_tutor(&s.tutor, &(RATE * 2), &public(&s.env, &s.close_key));
    assert_eq!(s.router.lesson(&id).rate, RATE);
}

#[test]
fn replacing_the_close_key_revokes_the_old_one() {
    let s = Setup::new();
    let id = s.open_with(0);
    let new_key = SigningKey::from_bytes(&[3; 32]);
    s.router.set_tutor(&s.tutor, &RATE, &public(&s.env, &new_key));
    let voucher = s.voucher(&id, 5_000);
    assert!(s.router.try_close(&id, &5_000, &voucher, &s.approval(&id, 5_000)).is_err());
    let approval = sign(&s.env, &new_key, &s.router.close_message(&id, &5_000));
    assert_eq!(s.router.close(&id, &5_000, &voucher, &approval), 5_000);
}

/// The tutor vanished: the student gets the unused money back alone, and the
/// tutor is still paid because someone settled inside the window.
#[test]
fn student_refunds_alone_after_the_window() {
    let s = Setup::new();
    let id = s.open_with(0);
    s.channel(&id).close_start();
    s.env.ledger().with_mut(|l| l.sequence_number += WINDOW - 1);
    assert!(s.channel(&id).try_refund().is_err());
    s.router.settle(&id, &40_000, &s.voucher(&id, 40_000));
    s.env.ledger().with_mut(|l| l.sequence_number += 1);
    s.channel(&id).refund();
    assert_eq!(s.balances(&id), (40_000, FUNDS - 40_000, 0, 0));
}

#[test]
fn salt_cannot_be_reused() {
    let s = Setup::new();
    s.open_with(0);
    let key = public(&s.env, &s.voucher_key);
    let salt = BytesN::from_array(&s.env, &[0; 32]);
    assert!(s.router.try_open(&s.student, &s.tutor, &key, &RATE, &DEPOSIT, &salt).is_err());
}

#[test]
#[should_panic]
fn constructor_rejects_an_empty_window() {
    let s = Setup::new();
    s.env.register(Router, (s.token.address.clone(), s.wasm.clone(), 0u32));
}
