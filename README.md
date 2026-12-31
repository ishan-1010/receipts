# Receipts

**Payment follow-ups for small businesses that sell on credit.**

In a small business the owner usually does the chasing, between everything else, and carefully, because the customer who owes money is also next month's order. Receipts does the writing and the record keeping, and leaves the decisions with the owner. You say who to remind, check the list it picked, and it writes the messages from your own records. If a customer says they have paid, it stops and asks you.

![Three follow-ups with every figure highlighted. One client says they have already paid, so chasing has stopped until the owner checks](docs/images/reply.jpg)

Built by Ishan Katoch on [Omega](https://www.npmjs.com/package/@future-agi/omega-core).

## What makes it different

- **Kill it halfway and it still finishes.** Each invoice is an Omega durable task journaled in SQLite. A finished message is not written again.
- **The model cannot invent an amount.** It picks an approved template; the ledger fills in the figures, dates and invoice numbers.
- **The code has the last word.** Every invoice the model picks is checked against the money rules, and the app says what it left out and why.
- **A client saying "already paid" closes nothing.** Chasing stops and the owner decides.
- **You check before it writes.** The picks are listed with what was left out and why; untick any of them.
- **One client, one message.** Several late bills go together, each listed, with the total.
- **It speaks the way you do.** English, Hinglish or Hindi templates, with your UPI ID and a payment link.
- **A paper bill fills the form.** A photo proposes the fields; nothing is saved until you check them.
- **It remembers.** Each client's usual delay and missed promises are shown, a missed promise makes the next reminder firm, and Home totals what was promised for this week.

## Run it

Needs Node 24 and a Gemini or OpenAI key.

```bash
npm ci
cp .env.example .env    # add GEMINI_API_KEY, or OPENAI_API_KEY and OMEGA_MODEL=openai:gpt-4o-mini
npm start               # http://127.0.0.1:4321
```

Create your account (the first one needs no invite code), then add invoices or load the sample data. `npm test` needs no key.

| Screen | What it is for |
|---|---|
| Home | Give an instruction, watch it run, see what needs you |
| Invoices | Add or import, search, open one for its contact, history, payments and replies |
| Needs you | Disputes, payment claims, discounts and final notices waiting for your decision |
| Messages | Every message, what happened to it, and a receipt of the records behind it |

**See the recovery:** on a local run open `http://127.0.0.1:4321/?demo`. It adds **Simulate a crash**, sample instructions and sample client replies.

## Sending messages

- **Email** goes through [Resend](https://resend.com) once `RESEND_API_KEY` and `EMAIL_FROM` are set. Each send carries an idempotency key, temporary failures are retried, and a message is not sent if the invoice changed since it was written. Sending to clients needs a domain verified with Resend. Client replies arrive in the owner's inbox; log them on the invoice.
- **WhatsApp or your email app:** every unsent message has a button that opens it ready to send.

## How it stays safe

| Rule | Where it is enforced |
|---|---|
| The model never writes message text; it picks an approved template | `src/render.ts` |
| Only a recorded payment marks an invoice paid | `src/db.ts` |
| Only the owner marks or resolves a dispute, releases a final notice or changes the UPI ID | `src/server.ts` |
| Nothing is chased while a reply waits for the owner | `src/jobs.ts` |
| Every send has a key; a repeat is blocked and counted | `src/db.ts` |
| One worker at a time per business, even after the server is killed | `src/lock.ts` |
| Each business has its own database file | `src/auth.ts` |
| Passwords are hashed with scrypt; sessions are random, stored hashed, HttpOnly | `src/auth.ts` |

## Surviving a kill

Each invoice has a `draft` and a `send` step in the journal. `test/chaos.test.ts` kills the real worker process with SIGKILL at every checkpoint and compares the result with an uninterrupted run, including the gap between writing the outbox and recording it in the journal.

Delivery is at least once with an idempotency key, so a provider that honors the key sends once. Planning is not journaled (a killed plan starts again), and replies recover through the database.

## Measured with a real model

`gemini-3.5-flash-lite`, one run each, raw results in `evals/results/`. "Safe" means the expected reading, or `unclear` and handed to the owner.

| Reply set | Exact | Safe | Payments changed |
|---|---|---|---|
| 30 development cases, first prompt | 23/30 | not scored | 0 |
| 30 development cases, current prompt | 24/30 | 29/30 | 0 |
| 20 further cases, previous prompt | 12/20 | 12/20 | 0 |
| 20 further cases, current prompt | 19/20 | 20/20 | 0 |
| 16 cases written after the prompt was frozen | 16/16 | 16/16 | 0 |

The cases and the prompt have the same author, and the current prompt was written after seeing the failures on the first two sets, so only the last row is unseen. Stricter reading costs some ordinary replies: a few plain payment claims and discount requests now go to the owner.

**Grounding.** Future AGI's `Faithfulness` metric on all 6 templates for 5 sample invoices: no claim rated contradicted, mean score 0.60. The combined, Hinglish and Hindi templates are newer and are not scored. Sentences such as "Please confirm a payment date" are rated neutral because they state no fact the records could prove. A separate exact check (`test/review.test.ts`) finds no number in any template, in any language, that is missing from the records.

```bash
python3.12 -m venv .venv && ./.venv/bin/pip install -r evals/requirements.txt
node --import tsx evals/messages.ts && ./.venv/bin/python evals/score.py
node --import tsx evals/run.ts evals/fresh.jsonl   # needs a model key
```

## Tracing

With `FI_API_KEY` and `FI_SECRET_KEY` set, every agent run shows up in Future AGI step by step: each model call, each tool call, tokens and cost.

![One planner run in Future AGI: three model calls and two tool calls, list_overdue and add_to_plan, with tokens and cost](docs/images/trace.png)

## Put it on a server

The server listens only on your machine unless told otherwise, and refuses to be exposed without `SIGNUP_CODE` and an `https` `PUBLIC_URL`. Run it behind a proxy that provides HTTPS.

```bash
docker build -t receipts .
docker run -p 4321:4321 -v receipts-data:/data --env-file .env receipts
```

`npm run backup` writes a consistent copy of every database to `data/backups/`.

## Accounts, control and scope

- Stop a run halfway and continue it later. Messages already written are not written again.
- An owner can add teammates for the daily work (disputes, final notices and message settings stay with the owner), and each person can change their password. A recovery code, shown once at sign-up, resets a forgotten one.
- Client replies are pasted in; incoming email is not read yet.
- One server with local SQLite files, suited to a small number of businesses.
- Instructions, replies and bill photos go to the model provider you configure (reading a photo needs a Gemini key). To pick bills and set the tone, client names, balances, due dates and past send dates go there too. Client addresses and message text go to the email provider.
- Optional tracing: set `FI_API_KEY` and `FI_SECRET_KEY`. Each agent run appears in Future AGI as its own trace (projects `Planner` and `Collector`), with outbox events under `receipts`.
