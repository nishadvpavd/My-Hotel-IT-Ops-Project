# Alert emails

When something serious goes wrong in a hotel, the console emails the people on that hotel's list. Nobody has to watch the dashboard.

## In the console

Administrators, and managers for their own branches, open **Alert settings** and choose **Edit** for a hotel:

- **Email addresses**, up to 10. A chain's head office can put its own address on the list of every hotel.
- **Alert rules.** Each rule can stay standard, always count as high, always count as a warning, or be off. Rules with numbers, such as free disk space, have their own limits. Untick **Email** for a high alert that should only show on the dashboard.

**Send test** sends a test to the saved addresses. The same page lists the latest emails and says why one was not sent. Changes are in the audit log.

## When an email goes out

- Every minute, the console looks for new high alerts. Warnings are never emailed.
- One problem is one email, however long it lasts. If it goes away and comes back within an hour, there is no second email.
- A hotel gets at most one alert email every 5 minutes, which lists everything new since the last one. If a whole hotel goes down, that is one email and not fifty.
- If the email service cannot be reached, the console tries again for about 5 hours.
- An email names the hotel, the device and the problem. It has no passwords, keys or IP addresses.

## Set up the email service

The console uses [Cloudflare Email Service](https://developers.cloudflare.com/email-service/). It works from Cloudflare without any password, and from a server or test copy in a hotel with a token.

You need a domain that uses Cloudflare for its DNS, for example `your-hotels.com`.

1. In the Cloudflare dashboard, open **Compute > Email Service > Email Sending**, choose **Onboard Domain** and pick the domain. Cloudflare adds the DNS records. If the domain already sends mail, for example with Microsoft 365, look at the records before you accept them.
2. Choose a sender address in that domain, for example `alerts@your-hotels.com`. It needs no mailbox.
3. **Console on Cloudflare:** add a secret named `ALERT_EMAIL_FROM` with the sender address in the application's settings. To put a link in the emails, also add `CONSOLE_URL` with the console's address. Nothing else is needed.
4. **Your own server or the test copy:** create an API token in Cloudflare that has only the permission **Email Sending: Edit**. Fill in `ALERT_EMAIL_FROM`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_EMAIL_TOKEN` in `.env`, or in `email.txt` for the test copy, and start it again. That computer needs internet access.
5. In the console, enter your own address for one hotel and choose **Send test**.

Never put the token in this repository or in a chat. If it was seen by someone, delete it in Cloudflare and make a new one.

## Cost and limits

Checked in December 2026 on Cloudflare's [pricing](https://developers.cloudflare.com/email-service/platform/pricing/) and [limits](https://developers.cloudflare.com/email-service/platform/limits/) pages:

- The Workers Paid plan ($5 a month), which the console needs anyway, includes 3,000 emails a month. After that, 1,000 emails cost $0.35. An alert to three people is counted here as three emails.
- Without the paid plan, emails only go to addresses that were verified in Cloudflare.
- A new account can send only a small number of emails a day at first. The limit grows with good use. Emails over it wait and are tried again.
