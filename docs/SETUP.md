# Set up the portal

## Once

1. **Database and functions.** `supabase login` with the account that owns the project, then `.\tools\deploy.ps1`.
   The address of the project is in `web/config.js` (with its publishable key) and in `tools/deploy.ps1`.
2. **Website.** GitHub → Settings → Pages → Source: *GitHub Actions*. It publishes `web/` on every push to `main`.
   On your own domain: set it there, and add its address as the secret `PAY_PAGES_URL` in step 3.
3. **Stripe keys**, in Supabase → Edge Functions → Secrets. Never in this repo, a chat or an email.

   | Secret | What |
   |---|---|
   | `STRIPE_TEST_KEY` | Restricted key from the Stripe sandbox, `rk_test_…` |
   | `STRIPE_TEST_WEBHOOK_SECRET` | `whsec_…` of the webhook below, from the sandbox |
   | `STRIPE_LIVE_KEY`, `STRIPE_LIVE_WEBHOOK_SECRET` | The same two from the live account, when you go live |

   What the restricted key must allow. In your account: Merchant Configuration *write*
   (`v2_account_merchant_write`) and Accounts *read* (`connected_account_read`). In connected accounts:
   Checkout Sessions *write*, Charges and Refunds *write*, Payment Intents *read*. Leave those last three on
   *none* in your account: the portal never needs them there, and the key then can't touch your own billing.
4. **Webhook**, in Stripe → Webhooks → Add destination → **Connected accounts**, to
   `https://<project>.supabase.co/functions/v1/pay/webhook`, with these events: `checkout.session.completed`,
   `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
   `refund.updated`, `refund.failed`, `charge.dispute.created`, `charge.dispute.closed`,
   `account.updated`.
5. **Close sign-ups.** Supabase → Authentication → Sign In / Providers → turn off *Allow new users to sign up*.
   A stranger's login opens nothing here anyway, because of the next step.
6. **The team.** Supabase → Authentication → Users → *Add user* (tick *Auto confirm*). Then, in the SQL editor:
   `select pay.add_staff('person@company.com');` To take it away: `select pay.remove_staff('person@company.com');`

## Add a restaurant

Portal → **Restaurants → Add a restaurant** → send the owner their link → it turns **Ready** when Stripe has
approved it → tick it for the apps that may use it. Test and live are set up apart.

The owner's link works for 7 days, asks for their email and ends once the form is complete.

## What it does by itself

- Asks Stripe for the real state every time; an event alone never marks anything paid.
- Looks at open payments every minute, so a lost event is only a delay.
- Sends money back in full if it lands after the payment closed or for the wrong amount.
- Notices refunds made in Stripe's dashboard, and tells the app.
- Opens the card page without an app's look if Stripe refuses that look.

## Move it to another Supabase project

Change the address and key in `web/config.js` and the project in `tools/deploy.ps1`, then follow *Once* again.
The functions write down their own new address the first time the team opens the portal.
