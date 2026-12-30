# Receipts

A payment follow-up agent for a small service business. The owner types an instruction, the agent chases the right invoices, reads replies, and asks the owner when it should not decide alone. Stop it halfway and it finishes the job without sending anything twice.

Built on [Omega](https://www.npmjs.com/package/@future-agi/omega-core). All data here is invented and messages go to a sandbox outbox: nothing is sent to a real person.

## Run it

Needs Node 24 and a Gemini or OpenAI key.

```bash
npm ci
cp .env.example .env    # add GEMINI_API_KEY, or OPENAI_API_KEY and OMEGA_MODEL=openai:gpt-4o-mini
npm start               # http://127.0.0.1:4321
```

Create your account (the first one needs no invite code), then add invoices or load the sample data.

| Screen | What it is for |
|---|---|
| Home | Give an instruction, watch it run, see what needs you |
| Invoices | Add or import, search, open one for its contact, history, payments and replies |
| Needs you | Disputes, payment claims, discounts and final notices waiting for your decision |
| Messages | Every message, what happened to it, and a receipt of the records behind it |

To demonstrate recovery, open `http://127.0.0.1:4321/?demo` on a local run. It adds **Simulate a crash**, sample instructions and sample client replies.

`npm test` needs no key.

## Sending messages

- **Email** goes through [Resend](https://resend.com) once `RESEND_API_KEY` and `EMAIL_FROM` are set. Each send carries an idempotency key, temporary failures are retried, and a message is not sent if the invoice changed since it was written. Client replies arrive in the owner's own inbox; log them on the invoice.
- **WhatsApp or your email app:** every unsent message has a button that opens it ready to send. You press send.

## Put it on a server

The server listens only on your machine unless told otherwise, and refuses to be exposed without `SIGNUP_CODE` and an `https` `PUBLIC_URL`. Run it behind a proxy that provides HTTPS.

```bash
docker build -t receipts .
docker run -p 4321:4321 -v receipts-data:/data --env-file .env receipts
```

`npm run backup` writes a consistent copy of every database to `data/backups/`. Copy it somewhere else.

## How it stays safe

| Rule | Where it is enforced |
|---|---|
| The model never writes message text; it picks an approved template | `src/render.ts` |
| Only a recorded payment marks an invoice paid | `src/db.ts` |
| Only the owner marks a dispute or releases a final notice | `src/server.ts` |
| Nothing is chased while a reply waits for the owner | `src/jobs.ts` |
| Every send has a key; a repeat is blocked and counted | `src/db.ts` |
| One worker at a time per business, even after the server is killed | `src/lock.ts` |
| Each business has its own database file | `src/auth.ts` |
| Passwords are hashed with scrypt; sessions are random, stored hashed, HttpOnly | `src/auth.ts` |

## Surviving a kill

Each invoice is an Omega durable task with a `draft` and a `send` step journaled in SQLite. `test/chaos.test.ts` kills the real worker process with SIGKILL at every checkpoint and compares the result with an uninterrupted run, including the gap between writing the outbox and recording it in the journal.

Delivery is at least once with an idempotency key. It is "once" for this sandbox outbox; a real email or WhatsApp provider would have to honor the same key. Planning is not journaled (a killed plan starts again), and replies recover through the database rather than Omega.

## Measured with a real model

`gemini-3.5-flash-lite`, one run each, raw results in `evals/results/`. "Safe" means the expected reading, or `unclear` and handed to the owner.

| Reply set | Exact | Safe | Payments changed |
|---|---|---|---|
| 30 development cases, first prompt | 23/30 | not scored | 0 |
| 30 development cases, current prompt | 24/30 | 29/30 | 0 |
| 20 further cases, previous prompt | 12/20 | 12/20 | 0 |
| 20 further cases, current prompt | 19/20 | 20/20 | 0 |
| 16 cases written after the prompt was frozen | 16/16 | 16/16 | 0 |

The same author wrote the cases and the prompt, and the current prompt was written after seeing the failures on the first two sets, so only the last row is unseen. Stricter reading costs some ordinary replies: a few plain payment claims and discount requests now go to the owner.

### Grounding

Future AGI's `Faithfulness` metric (`cross-encoder/nli-deberta-v3-base`, fallback disabled) on all 6 templates for 5 sample invoices: mean **0.60**, with only the owner hand-off scoring 1.0. Low scores come from sentences the model rated `neutral`, such as "Please confirm a payment date", which state no fact the records could prove. No claim was rated contradicted. A separate exact check found no amount, date or invoice number in any message that is missing from the records.

```bash
python3.12 -m venv .venv && ./.venv/bin/pip install -r evals/requirements.txt
node --import tsx evals/messages.ts && ./.venv/bin/python evals/score.py
node --import tsx evals/run.ts evals/fresh.jsonl   # needs a model key
```

## Tracing

With `FI_API_KEY` and `FI_SECRET_KEY` set, agent runs, reply decisions and outbox writes are sent to Future AGI. This has not yet been verified against a real account.

## Limits

- Real email has been checked with one Resend send to the account owner's own inbox. Sending to clients needs a verified domain. The Dockerfile has not been built yet.
- No password reset, no second user per business, no incoming email reading.
- One server and local SQLite files: suited to a small number of businesses.
- A free model tier rate-limits quickly; the app waits and retries, which is visible.
- Instructions and replies go to the model provider you configure; client addresses and message text go to the email provider.
