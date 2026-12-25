import { readFile } from 'node:fs/promises';
import { publicHex } from '@sedetik/protocol';
import { Chain, keypairSigner } from '@sedetik/protocol/chain';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { TutorBot } from './bot.ts';
import { LIMITS } from './lesson.ts';
import { stellarPayouts } from './payout.ts';
import { LessonServer } from './server.ts';
import { Store } from './store.ts';

const DEMO_RATE = 10_000n; // 0.001 XLM per second
const file = (path: string) => readFile(new URL(path, import.meta.url));

const deployment = JSON.parse(String(await file('../../../deployments/testnet.json')));
const network = Networks.TESTNET;
const router: string = process.env.ROUTER ?? deployment.router;
const rpcUrl = process.env.RPC_URL ?? 'https://soroban-testnet.stellar.org';
const store = new Store(process.env.DATABASE ?? 'sedetik.sqlite');

// Testnet keys made on first run and kept in the database, so there is nothing to configure.
const keypair = (name: string) =>
  Keypair.fromSecret(store.setting(name, () => Keypair.random().secret()));
const feePayer = keypair('fee_payer');
const tutor = keypair('demo_tutor');
const closeKey = keypair('demo_close_key');

const chain = new Chain({ rpcUrl, network, router });
await Promise.all([feePayer, tutor].map(async (key) => {
  if (!await chain.exists(key.publicKey())) await chain.fund(key.publicKey());
}));
const known = await chain.tutor(feePayer.publicKey(), tutor.publicKey()).catch(() => null);
if (known?.rate !== DEMO_RATE || known.closeKey !== publicHex(closeKey)) {
  await chain.setTutor(keypairSigner(tutor, network), DEMO_RATE, publicHex(closeKey));
}

const payouts = stellarPayouts(chain, feePayer);
const config = { network, router, rpcUrl, demoTutor: tutor.publicKey() };
const server = new LessonServer(
  { network, router, store, payouts, limits: LIMITS },
  (request, response) => {
    if (request.url !== '/api/config') return response.writeHead(404).end();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(config));
  },
);
const port = await server.listen(Number(process.env.PORT ?? 8787));
const bot = new TutorBot({
  url: `ws://127.0.0.1:${port}/ws`, network, router, tutor: tutor.publicKey(), closeKey,
  recording: await file('../assets/demo-tutor.pcm'),
  voucherKey: async (channel) => (await payouts.lesson(channel)).voucherKey,
});
await bot.ready;
console.log(`Sedetik server on http://localhost:${port}, demo tutor ${tutor.publicKey()}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    bot.stop();
    await server.stop();
    store.close();
    process.exit(0);
  });
}
