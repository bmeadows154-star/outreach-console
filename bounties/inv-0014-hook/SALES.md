# Getting paid: live rails and the copy to get the first buyer

## 1. What is live right now

**Stripe checkout — `$9`, live, accepts cards, pays out to your account:**

<https://buy.stripe.com/28EdRbgNebL7c0k2yN9AA00>

- Account `acct_1Ufgf8RPA57WioQE`, `charges_enabled: true`, `payouts_enabled: true`,
  daily payouts to the debit card ending 8194. Nothing else to set up.
- Buyer sees a hosted Stripe page and pays by card. Files are delivered by reply to
  the receipt email — the confirmation page says exactly that.

**Gumroad — published and live, instant automatic delivery:**

<https://meadowlark268.gumroad.com/l/claude-code-guardrails-live>

Product `Ht75RuXbQV9pX5p0XQ4fyQ==`, `published: true`, `$9+` (pay-what-you-want,
$9 suggested), 30-day refund policy. The four files live in four buyer-only content
pages (install, `pre_tool_use.py`, `README.md`, `test_hook.py`), so a buyer gets them
immediately after payment with no email from you. This is the better rail.

There is a second, older product at `/l/claude-code-guardrails` that is still an
unpublished draft with the same content — delete it from the Gumroad dashboard so it
doesn't confuse you later.

## 2. Why nothing has been collected yet

A working checkout is not a sale. There is no traffic to either page, and I have no
channel that can post to strangers: no email account, no social account, no ad
account. Everything below is copy you can paste in under two minutes, but the send
has to come from you.

The realistic first-dollar paths, cheapest first:

1. **Someone you already talk to** who uses Claude Code. One DM, one $9 payment,
   done today. This is the highest-probability sale by a wide margin.
2. **A comment in a place Claude Code users already are** (see copy below), where the
   message answers a real question rather than announcing a product.
3. **Gumroad Discover**, once the product is published and has a cover image — free
   traffic, but it takes days to index and it rewards products with sales.

## 3. Copy you can post

### A. DM or email to one person you know uses Claude Code

> Hey — you're running Claude Code, right? I built a small hook that stops it from
> running `rm -rf`, `git push --force`, or a `DELETE` with no `WHERE` before it
> executes, and logs every attempt. Two-command install, plain Python, no deps. It's
> $9: https://meadowlark268.gumroad.com/l/claude-code-guardrails-live — if it doesn't work in your
> setup I'll refund you, and I'd genuinely like to know either way.

### B. Comment where someone is asking about agent safety or a near-miss

> The cheap fix for this is a `PreToolUse` hook — Claude Code sends the command to
> your script before running it, and you answer with `permissionDecision: "deny"`.
> I wrote one that catches `rm -rf` in every spelling (including behind `sudo` and
> inside `find -exec`), `git push --force`, `DROP TABLE`, `TRUNCATE`, and `DELETE`
> without a `WHERE`, and appends each blocked attempt to
> `~/.claude/hooks/blocked.log`. `git push --force-with-lease` still works, so it
> doesn't get in the way. Install is two commands. Happy to paste the script if you
> want it; the packaged version with the tests is $9 at
> https://meadowlark268.gumroad.com/l/claude-code-guardrails-live

Only post this where the question is actually about this. Pasting it into unrelated
threads is the fastest way to get removed and to look like spam.

### C. X / short post

> Claude Code will happily run `rm -rf`. One bad instruction and your repo is gone.
>
> I wrote a PreToolUse hook that denies `rm -rf`, `git push --force`, `DROP TABLE`,
> `TRUNCATE` and `DELETE` without `WHERE`, logs every attempt, and stays out of the
> way otherwise. Two-command install, stdlib Python.
>
> $9 → https://meadowlark268.gumroad.com/l/claude-code-guardrails-live

### D. If someone asks "is this on GitHub?"

> The source is plain Python you get after checkout — no dependencies, nothing
> obfuscated, about 170 lines. If you'd rather read it first, say so and I'll send
> the file.

## 4. Prove delivery works, for free

Gumroad has no test mode and I have no card, so I cannot complete a purchase for you.
This is the two-minute version you can run yourself:

1. Open the product → **Checkout** (or **Share**) → **Discounts** → new discount,
   **100% off**, any code such as `SELFTEST`, applies to all versions.
2. Open `https://meadowlark268.gumroad.com/l/claude-code-guardrails-live/SELFTEST`
   and complete the purchase — it costs $0 and no card is charged.
3. You land on the product's content pages. You should see **four pages**: *Start
   here*, *pre_tool_use.py*, *README.md*, *test_hook.py*, and the script should be
   readable in full.
4. Grab the script from that page, run `python3 test_hook.py` beside it, and expect
   `0 failures`.
5. Delete the discount code and refund or keep the $0 order — either is fine.

If any of those five steps is not true, the listing needs fixing before a real buyer
sees it. Tell me which step failed.

## 5. After the first real sale

- Gumroad collects the payment and pays out on its own schedule to the payout method
you connected; `$9` leaves roughly `$7.50` after Gumroad's 10% plus the card fee.
- Nothing to deliver by hand: the buyer gets the content pages immediately, and the
  receipt carries the link back to them.
- Keep the Stripe link (`https://buy.stripe.com/28EdRbgNebL7c0k2yN9AA00`) as a backup
  for anyone who would rather pay by card link than through Gumroad — delivery on
  that one is manual, by reply to the receipt.
