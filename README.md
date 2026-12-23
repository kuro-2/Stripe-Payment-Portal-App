# Payment portal

Card payments for any restaurant app. An app says "take $25 for this restaurant", gets a payment page
back, and is told when it is paid. The portal runs on its own: its own code, database, logins and website.
**Apps join it only through the API**, with their own key.

```
your app's server ──take a payment──► portal ──► Stripe page, in the restaurant's own account
        ▲                               │  ▲
        └───────── signed update ───────┘  └──── signed event from Stripe ("look again")
```

- **One main Stripe account (Connect).** Each restaurant is a connected account and is paid into its own bank.
- **Card details never reach us.** Guests pay on Stripe's page: card, Apple Pay, Google Pay.
- **Test and live never mix.** The app's key decides which one it is.
- **A repeat can't charge or refund twice**, a lost message is only a delay, and money that arrives late or
  for the wrong amount goes straight back.

| Read | For |
|---|---|
| [docs/CONNECT_AN_APP.md](docs/CONNECT_AN_APP.md) | Adding card payments to an app |
| [docs/SETUP.md](docs/SETUP.md) | Setting up or moving the portal, Stripe keys, the team, going live |

## Website

<https://kuro-2.github.io/Stripe-Payment-Portal-App/>

| Page | For |
|---|---|
| `/` | Our team: restaurants, payments, refunds, disputes, apps and their keys |
| `/owner.html#…` | The owner's private link to Stripe's form |
| `/return.html` | Thank-you page for guests, in the look of the app they came from |
| `/demo.html` | A small example shop, test money only |

## What is where

| Folder | What |
|---|---|
| `web/` | The website: plain HTML and JavaScript, no build step. `config.js` holds the project's address |
| `supabase/functions/pay` | The API |
| `supabase/functions/demo-shop` | The example app |
| `supabase/functions/_shared/pay_client.ts` | The file to copy into an app |
| `supabase/migrations` | The database |
| `supabase/tests`, `supabase/local` | Tests that need no Supabase and no Stripe |

## Tests

```bash
deno test supabase/functions          # the rules
bash supabase/local/run_local.sh      # the database and the whole flow, on a local PostgreSQL
```
Both run on GitHub for every push.
