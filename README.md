# Our Kitchen

Meal planning for two: a weekly plan, recipes with cooking mode, a pantry that learns how often you rebuy things, and a shared shopping list. It's a single-page web app (`index.html`) that you can install on your phone, with data synced through Supabase.

## Supabase setup

The app stores everything in one row per kitchen in the `user_data` table (`kitchen_*` columns). A kitchen belongs to one login and can be shared with another (step 7). These optional steps turn on the newer features:

### 1. Live updates between phones

Turn this on and a change made on one phone shows up on the other straight away. Without it, the app still syncs safely, but it only checks for changes every 15 seconds and whenever you open it.

In the Supabase dashboard, open **SQL Editor** and run:

```sql
alter publication supabase_realtime add table public.user_data;
```

(Or go to **Database → Publications → supabase_realtime** and switch on `user_data`.)

### 2. Import recipes from a link

Recipe import uses a small Edge Function in `supabase/functions/import-recipe`. It fetches the recipe page, because browsers can't read other websites directly. Only signed-in users of the app can call it.

Deploy it with the Supabase CLI:

```bash
supabase login
supabase link --project-ref <your-project-ref>
supabase functions deploy import-recipe --no-verify-jwt
```

`--no-verify-jwt` is correct here: the function checks the sign-in itself, which works with both the legacy and the new Supabase API keys.

Without the CLI: go to **Edge Functions → Deploy a new function → Via editor**, name it `import-recipe`, paste in the contents of `supabase/functions/import-recipe/index.ts`, and turn off **Verify JWT** in the function's settings.

On Android, once the app is installed you can also share a link from Chrome straight to **Our Kitchen** to import it.

### 3. Settings column (for calendars and Siri)

Calendars and the Siri key are stored in one more column, so they're shared between your phones. In **SQL Editor**, run:

```sql
alter table public.user_data add column if not exists kitchen_settings jsonb;
```

Until this is done the app works as before, keeps calendar links on the phone they were added on, and shows this step in **Settings**.

### 4. Calendars on the meal plan

The meal plan can show evening plans from a calendar link, such as an iCloud public calendar. Busy evenings appear on the dinner slots. **Fill empty dinners** leaves nights out free and picks quicker recipes for busy nights. The `calendar-events` function reads the calendar, because browsers can't. Only signed-in users can call it.

```bash
supabase functions deploy calendar-events --no-verify-jwt
```

Then, in the app, go to **Settings → Calendars → Add a calendar**. To get the link on an iPhone:
1. Open the Calendar app and tap **Calendars**.
2. Tap **ⓘ** next to the calendar.
3. Turn on **Public Calendar**, tap **Share Link…**, then **Copy**.

Anyone with a public calendar link can see that calendar's events. Turning **Public Calendar** off stops the link working. Google and Outlook calendars also work, using their secret iCal (.ics) address.

### 5. Siri and the shopping list

The `kitchen-shortcut` function lets an iPhone Shortcut do three things without signing in:
- add to the shopping list ("Hey Siri, kitchen list… milk, eggs and bread")
- say what's on the list
- say what's for dinner tonight

It uses a private key made in the app. It reads and writes the database with the service role key that Supabase gives Edge Functions automatically, so that key never leaves the server. It needs the settings column from step 3.

```bash
supabase functions deploy kitchen-shortcut --no-verify-jwt
```

Then, in the app, go to **Settings → Siri → Set up Siri** and follow the steps shown there on each phone. **Make a new key** in the same place turns off old Shortcuts.

### 6. Recipe photos

Photos you add to recipes are stored in Supabase Storage. The phone shrinks each one first. In **SQL Editor**, run this once:

```sql
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('recipe-photos', 'recipe-photos', true, 5242880, array['image/jpeg'])
on conflict (id) do nothing;
create policy "Add own recipe photos" on storage.objects for insert to authenticated
with check (bucket_id = 'recipe-photos' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "Remove own recipe photos" on storage.objects for delete to authenticated
using (bucket_id = 'recipe-photos' and (storage.foldername(name))[1] = auth.uid()::text);
```

This creates a `recipe-photos` bucket. Only your signed-in account can add or delete photos, in its own folder. The photos themselves are public links, so anyone with a photo's address can view it. Your recipes stay private. The app shows this SQL if you try to add a photo before running it.

Without the CLI, deploy either function the same way as step 2: create a function with that name in the dashboard editor, paste in its `index.ts`, and turn off **Verify JWT**.

### 7. Sharing a kitchen between two logins

Two people with their own logins can share one kitchen: the same plan, recipes, pantry, lists and settings. One person invites the other with a code, and the other joins. Their own data is kept aside, and comes back if they leave.

This needs two small tables, a function that checks invite codes, and permission for members to read and save the shared kitchen. **Settings → Sharing** shows the SQL to copy until this is done, or copy it from `SHARING_SQL` in `index.html`. Paste it into **SQL Editor** and run it once. It's safe to run again.

Then:
1. On the phone whose kitchen you want to keep, go to **Settings → Sharing → Invite someone** and send the code. Each code works once, for 7 days.
2. On the other phone, go to **Settings → Sharing → Join a kitchen** and enter the code. They can choose to bring their recipes with them. Recipes with the same name aren't copied twice.

Either person can stop sharing: the owner with **Remove**, the other with **Leave shared kitchen**.

## Releasing changes

Installed copies of the app are served by the service worker from its cache. When you change `index.html`, bump `APP_VERSION` in `index.html` and `CACHE_VERSION` in `sw.js` together, so phones pick up the new version.
