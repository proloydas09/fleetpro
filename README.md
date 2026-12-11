# FleetPro deployment

FleetPro is a multi-tenant SaaS for independent fleet businesses. Each owner gets an isolated fleet workspace, a 14-day trial, and monthly or annual Razorpay subscriptions. Supabase provides owner email/password authentication, Driver phone/password authentication, private fleet data, and private storage for customer Aadhaar uploads. The browser uses only the Supabase publishable key; service-role and Razorpay secrets stay in Supabase Edge Functions.

## 1. Configure Supabase

1. Create a Supabase project and keep its database password private.
2. In **SQL Editor**, run [`database/setup.sql`](./database/setup.sql), then [`database/role-based-access.sql`](./database/role-based-access.sql). On an existing installation, rerun the updated role migration: it creates owner subscriptions, starts trials for new self-service owner registrations, marks existing owners as requiring a subscription, and enforces entitlement in database policies and Driver operations.
3. Run or rerun [`database/driver-location.sql`](./database/driver-location.sql) after the role migration to enable secure Driver location sharing and apply subscription enforcement to location access.
4. If an existing installation has not configured customer Aadhaar uploads, run [`database/trip-customer-aadhaar.sql`](./database/trip-customer-aadhaar.sql) after the role migration.
5. Keep the **Email** auth provider enabled. Driver accounts use password authentication and an internal, non-deliverable email alias derived from the phone number; the Driver enters only their phone number and password. Phone/SMS authentication and an SMS provider are not required.
6. In **Authentication → Settings**, enable public sign-ups for fleet owners. Add the local and deployed FleetPro URLs to the redirect allowlist. Email confirmation is recommended; owner access and the 14-day trial are created by the protected database trigger. Drivers still cannot self-register.
7. Copy the Supabase **Project URL** and **publishable key** into `url` and `anonKey` in [`js/backend-config.js`](./js/backend-config.js). Set `monthlyPricePaise` and `annualPricePaise` to the corresponding public plan amounts in paise (for example, ₹999 is `99900`). Keep Razorpay secrets out of frontend code and Git.

## 2. Configure Razorpay plans and deploy billing functions

1. In Razorpay, create one monthly and one annual recurring plan. Copy each Plan ID and make sure its amount matches the public prices in `js/backend-config.js`.
2. Set server-only function secrets from the repository root:

   ```sh
   supabase secrets set RAZORPAY_KEY_ID="your-key-id" RAZORPAY_KEY_SECRET="your-key-secret" RAZORPAY_WEBHOOK_SECRET="your-webhook-secret" RAZORPAY_PLAN_MONTHLY_ID="your-monthly-plan-id" RAZORPAY_PLAN_ANNUAL_ID="your-annual-plan-id"
   ```

3. Configure the Razorpay webhook URL as `https://<project-ref>.supabase.co/functions/v1/razorpay-webhook`. Subscribe to `subscription.authenticated`, `subscription.pending`, `subscription.activated`, `subscription.charged`, `subscription.resumed`, `subscription.halted`, `subscription.paused`, `subscription.cancelled`, `subscription.completed`, `subscription.expired`, and `payment.failed`. Use the same webhook secret in Supabase.
4. Deploy the billing functions:

   ```sh
   supabase functions deploy create-subscription
   supabase functions deploy razorpay-webhook --no-verify-jwt
   ```

Razorpay webhooks are signature-verified before they can change subscription state. The browser never decides whether a payment succeeded. Do not deploy paid checkout until both plan IDs, matching prices, and Razorpay secrets are configured.

## 3. Existing Admin account (optional)

1. In Supabase **Authentication → Users**, invite or create the initial Admin account using their email.
2. Find the Admin's auth UUID:

   ```sql
   select id, email from auth.users where email = 'admin@example.com';
   ```

3. Map that account as Admin, replacing the UUID:

   ```sql
   insert into public.fleet_access (user_id, owner_id, role, driver_id)
   values ('<ADMIN_AUTH_USER_UUID>', '<ADMIN_AUTH_USER_UUID>', 'admin', null)
   on conflict (user_id) do update
   set owner_id = excluded.owner_id, role = 'admin', driver_id = null;
   ```

   Ensure the manually provisioned owner also has a subscription record:

   ```sql
   insert into public.owner_subscriptions (owner_id, status)
   values ('<ADMIN_AUTH_USER_UUID>', 'incomplete')
   on conflict (owner_id) do nothing;
   ```

Existing Admin accounts are marked as requiring a subscription by the role migration. Their fleet data is retained but inaccessible until Razorpay confirms an active subscription. New owners should use **Create a business account** instead; the database creates their owner role and trial automatically.

## 4. Deploy the Driver invitation function

The Admin-only `invite-driver` Supabase Edge Function creates a Driver password account, assigns its protected `fleet_access` mapping, and supports Admin password resets. It verifies the Admin session and fleet ownership, and keeps its service-role credential on the server.

Install the Supabase CLI, then from the repository root run:

```sh
supabase login
supabase link --project-ref kvpiealmuopazmzvscsu
supabase functions deploy invite-driver
```

Supabase supplies `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` to the deployed function. Do not copy these server credentials into `js/backend-config.js`.

## 5. Invite a Driver from FleetPro

1. Sign in as Admin, open **Drivers**, and add the Driver using the phone number they will use to log in.
2. Assign the Driver to an active car and ensure the car is assigned back to that Driver.
3. When adding a Driver, enter and confirm a password. FleetPro saves the Driver record and provisions their login through the protected Edge Function. To set or reset a password later, open the Driver profile and choose **Set / Reset Driver Password**.
4. Share the password with the Driver directly. The Driver opens the same FleetPro URL, chooses the **Driver** tab, and signs in with their registered phone number and password. No email address or SMS code is needed.

Ten-digit Indian mobile numbers are treated as `+91`; other numbers should be entered with their country code. Driver login aliases are generated on the server from the normalized phone number and are not real email addresses. Changing a Driver's phone updates the login alias for an already-linked account. Driver account and role provisioning/password updates are handled by the Edge Function, not by client-side SQL or user-editable metadata. Drivers without an active assigned car cannot enter their workspace or submit trips/expenses.

Drivers receive only their assigned car, their own trips, and their own expenses. After sign-in, the browser asks Drivers for location permission and shares their location while they remain signed in; a role-checked database function writes the location, and only the Driver's fleet Admin can read it. The Admin dashboard shows an in-app OpenStreetMap view with live and last-known Driver positions, timestamps, and ongoing-trip details; selecting a Driver opens their profile with a map centered on their location. Positions refresh every 30 seconds. Location sharing requires HTTPS (or localhost) and an explicit browser/device permission. Browser geolocation runs only while the app is open; it is not background tracking after closing the app or signing out. Driver trips update fleet earnings; Driver expenses are submitted as pending for Admin review. The Edge Function must be deployed before Admins can create Driver accounts or set/reset passwords.

The Admin-only **Documents** tab groups Driver-uploaded odometer photos by Driver and trip, and shows Driver-submitted expense receipts under each Driver. It also retains the existing vehicle/Driver document expiry overview.

## 6. Deploy to GitHub Pages

1. Push the repository, including `js/backend-config.js` with the public Supabase URL and publishable key, to GitHub. Never commit a service-role key or database password.
2. In repository **Settings → Pages**, choose **GitHub Actions** as the deployment source.
3. Push to `main` or run **Deploy to GitHub Pages** from the **Actions** tab.
4. Open `https://<owner>.github.io/<repository>/`. This repository's URL is `https://proloydas09.github.io/fleetpro/`.
5. In Supabase **Authentication → URL Configuration**, set the deployed app URL as the Site URL and add it to Redirect URLs.

The included `_headers` file can be used by compatible static hosts such as Cloudflare Pages; GitHub Pages does not apply it.

## Local/demo mode

If Supabase configuration is blank or the Supabase client CDN is unavailable, the app explicitly runs in demo mode with sample data. Demo mode is an Admin-only preview; changes are not saved. SaaS signup and role-based access require the updated role migration. Driver management requires the deployed `invite-driver` function; paid checkout requires both billing functions and Razorpay configuration. Serve the repository over HTTP rather than opening `index.html` directly.
