// Supabase Edge Function: kitchen-shortcut
// Lets an iPhone Shortcut (and so Siri) talk to the app without signing in, using the private
// key shown in the app under Settings → Siri. Anyone with the key can add to and read the
// shopping list and see what's planned for dinner, nothing else. Reset the key in the app to
// turn old Shortcuts off.
//
// Deploy:  supabase functions deploy kitchen-shortcut --no-verify-jwt
// Needs the kitchen_settings column (see README). Uses the service role key that Supabase
// provides to Edge Functions automatically; it never leaves the server.
//
// Request (POST JSON, form fields or query string):
//   { key, add: "milk, eggs and bread" }   adds items to the shopping list
//   { key, action: "list" }                says what's on the list
//   { key, action: "tonight" }             says what's planned for dinner today
// The reply is a plain-text sentence, ready for Siri to say.

const DAYS = ['Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Kept in step with CATEGORY_KEYWORDS in index.html
const CATEGORY_KEYWORDS: Record<string, string[]> = {
  'Fruit & Veg': ['apple','banana','orange','lemon','lime','grape','strawberr','blueberr','raspberr','mango','pear','peach','melon','avocado','tomato','potato','onion','garlic','carrot','broccoli','spinach','lettuce','cucumber','pepper','courgette','aubergine','mushroom','celery','leek','cabbage','kale','sweetcorn','corn on','baby corn','sugar snap','mangetout','pumpkin','fennel','shallot','pea','bean','lentil','salad','herb','basil','coriander','parsley','mint','ginger','chilli','fruit','veg','vegetable','spring onion','sweet potato','butternut','beetroot','radish','asparagus','tenderstem','rocket','watercress','pak choi'],
  'Meat & Fish': ['chicken','beef','pork','lamb','mince','steak','sausage','bacon','ham','turkey','duck','salmon','tuna','cod','prawn','shrimp','fish','fillet','breast','thigh','wing','rib','gammon','chorizo','pepperoni','salami','mackerel','haddock','sea bass','crab','lobster','anchov','burger','meatball','pancetta','prosciutto'],
  'Dairy': ['milk','cheese','butter','yogurt','yoghurt','cream','creme fraiche','egg','margarine','spread','cheddar','mozzarella','parmesan','brie','camembert','gouda','feta','halloumi','mascarpone','ricotta','quark','skyr','fromage'],
  'Bakery': ['bread','roll','baguette','croissant','muffin','cake','pastry','scone','wrap','pitta','naan','bagel','brioche','sourdough','crumpet','pancake','waffle','tortilla','ciabatta','focaccia','hot cross'],
  'Frozen': ['frozen','ice cream','pizza','fish finger','nugget','lolly','sorbet','gelato','frozen veg','frozen fruit','potato waffle','garlic bread'],
  'Drinks': ['water','juice','squash','cola','coke','pepsi','lemonade','tonic','beer','wine','spirit','coffee','tea bag','oat milk','almond milk','soy milk','coconut milk','smoothie','kombucha','prosecco','gin','vodka','rum','whisky','cider','ale','lager','sparkling','fizzy','cordial'],
  'Cupboard': ['pasta','rice','noodle','cereal','oat','porridge','sugar','salt','pepper','oil','vinegar','sauce','ketchup','mustard','mayo','mayonnaise','stock','gravy','spice','cumin','paprika','turmeric','cinnamon','tin','can','soup','baked bean','chopped tomato','coconut','nut','seed','honey','jam','marmalade','peanut butter','chocolate','biscuit','crisp','snack','cracker','flour','couscous','quinoa','soy sauce','worcester','tabasco','sriracha','chutney','pickle','olive','caper','passata','pesto','curry paste','dried'],
  'Household': ['soap','detergent','washing','fabric','bleach','cleaner','sponge','cloth','bin bag','kitchen roll','toilet roll','tissue','foil','cling film','bag','battery','candle','air freshener','dishwash','rinse aid','hand wash','shower','shampoo','conditioner','toothpaste','deodorant','razor'],
};

// Keywords match at the start of a word, so "gin" doesn't match "original"
const kwMatch = (lower: string, kw: string) => { let i = lower.indexOf(kw); while (i >= 0) { if (i === 0 || !/[a-z]/.test(lower[i - 1])) return true; i = lower.indexOf(kw, i + 1); } return false; };
export function guessCategory(name: string) {
  const lower = name.toLowerCase();
  for (const [cat, keywords] of Object.entries(CATEGORY_KEYWORDS)) if (keywords.some(kw => kwMatch(lower, kw))) return cat;
  return 'Other';
}

// "Some milk, eggs and a loaf of bread." -> ["Milk", "Eggs", "Loaf of bread"]
export function splitItems(text: string): string[] {
  return String(text || '')
    .split(/\s*(?:,|;|\n|&|\+|\band\b|\bplus\b|\balso\b)\s*/i)
    .map(s => s.trim().replace(/[.!?]+$/, '').replace(/^(?:and|some|a|an|the|more)\s+/i, '').trim())
    .filter(s => s && s.length <= 80)
    .map(s => s[0].toUpperCase() + s.slice(1))
    .slice(0, 20);
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim().replace(/(es|s)$/, '');
export function joinWords(a: string[]) {
  return a.length <= 1 ? (a[0] || '') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
}
const lc = (s: string) => /^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;

// deno-lint-ignore no-explicit-any
type Item = Record<string, any>;
export function addItems(list: Item[], text: string, now = new Date()) {
  const names = splitItems(text);
  if (!names.length) return { list, reply: "I didn't catch anything to add." };
  const have = new Set(list.filter(i => !i.checked).map(i => norm(String(i.name || ''))));
  const added: string[] = [], already: string[] = [];
  const next = [...list];
  for (const name of names) {
    if (have.has(norm(name))) { already.push(name); continue; }
    have.add(norm(name)); added.push(name);
    next.push({ id: now.getTime().toString(36) + Math.random().toString(36).slice(2, 7), name, qty: '', category: guessCategory(name),
      checked: false, addedAt: now.toISOString(), addedBy: 'Siri' });
  }
  let reply = added.length ? `Added ${joinWords(added.map(lc))} to the shopping list.` : '';
  if (already.length) reply += `${reply ? ' ' : ''}${joinWords(already)} ${already.length > 1 ? 'are' : 'is'} already on it.`;
  return { list: added.length ? next : list, reply };
}
export function listReply(list: Item[]) {
  const open = list.filter(i => !i.checked && !i.hist);
  const names = (l: Item[]) => l.map(i => String(i.name || '').trim()).filter(Boolean);
  const main = names(open.filter(i => i.list !== 'extras')), extras = names(open.filter(i => i.list === 'extras'));
  if (!main.length && !extras.length) return 'The shopping list is empty.';
  const say = (a: string[]) => joinWords(a.slice(0, 25).map(lc)) + (a.length > 25 ? ', and more' : '');
  const parts: string[] = [];
  if (main.length) parts.push(`There ${main.length === 1 ? 'is 1 thing' : `are ${main.length} things`} on the shopping list: ${say(main)}.`);
  else parts.push('The main shopping list is empty.');
  if (extras.length) parts.push(`${main.length ? 'And on' : 'On'} the extras list: ${say(extras)}.`);
  return parts.join(' ');
}

// Today's date and day in the household's time zone
function today(tz: string, now: Date) {
  let p: Record<string, string> = {};
  try {
    for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' }).formatToParts(now)) p[x.type] = x.value;
  } catch { return today('Europe/London', now); }
  return { y: +p.year, m: +p.month, d: +p.day, weekday: WEEKDAY[p.weekday] };
}
// deno-lint-ignore no-explicit-any
export function tonightReply(mealplans: Record<string, any>, recipes: Item[], tz: string, now = new Date()) {
  const t = today(tz, now);
  const di = (t.weekday + 1) % 7; // Sat = 0
  const sat = new Date(Date.UTC(t.y, t.m - 1, t.d - di));
  // The app names each week after its Saturday; on phones ahead of UTC that can be the day before
  const keys = [0, -1, 1].map(o => new Date(sat.getTime() + o * 86400000).toISOString().slice(0, 10));
  const plan = keys.map(k => mealplans?.[k]).find(Boolean);
  const cell = plan?.cells?.[`${DAYS[di]}-Dinner`];
  const items = (Array.isArray(cell) ? cell : cell ? [cell] : []).filter(Boolean); // a meal can have several dishes
  const name = (id: string) => recipes.find(r => r.id === id)?.name;
  if (items[0] === '__OUT__') return "You're eating out tonight.";
  // deno-lint-ignore no-explicit-any
  const labels = items.map((v: any) => typeof v === 'string' ? name(v)
    : v?.leftover ? `leftovers${name(v.leftover) ? ' of ' + name(v.leftover) : ''}` : v?.note).filter(Boolean);
  return labels.length ? `Tonight it's ${joinWords(labels)}.` : "Nothing's planned for dinner tonight.";
}

const text = (s: string, status = 200) => new Response(s, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' } });

async function readParams(req: Request): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  new URL(req.url).searchParams.forEach((v, k) => { out[k] = v; });
  if (req.method === 'POST') {
    const type = req.headers.get('content-type') || '';
    try {
      if (type.includes('json')) {
        const b = await req.json();
        for (const [k, v] of Object.entries(b || {})) out[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      } else if (type.includes('form')) {
        (await req.formData()).forEach((v, k) => { out[k] = String(v); });
      } else {
        const body = (await req.text()).trim();
        if (body && !out.add) out.add = body;
      }
    } catch { /* fall through with what we have */ }
  }
  return out;
}

if (import.meta.main) Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' } });
  const p = await readParams(req);
  const key = (p.key || '').trim();
  if (key.length < 20) return text('This Shortcut needs the key from the app: open Our Kitchen, Settings, Siri.');
  const action = (p.action || (p.add ? 'add' : 'list')).toLowerCase();

  const { createClient } = await import('npm:@supabase/supabase-js@2');
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: rows, error } = await admin.from('user_data')
      .select('user_id, updated_at, kitchen_shopping, kitchen_mealplans, kitchen_recipes, kitchen_settings')
      .eq('kitchen_settings->>shortcutKey', key).limit(2);
    if (error) return text("Sorry, the kitchen list isn't available right now.");
    if (!rows || rows.length !== 1) return text("That key isn't recognised. Copy it again from the app: Settings, Siri.");
    const row = rows[0];
    const shopping: Item[] = Array.isArray(row.kitchen_shopping) ? row.kitchen_shopping : [];
    if (action === 'list') return text(listReply(shopping));
    if (action === 'tonight' || action === 'dinner')
      return text(tonightReply(row.kitchen_mealplans || {}, row.kitchen_recipes || [], row.kitchen_settings?.tz || 'Europe/London'));
    if (action !== 'add') return text("Sorry, I don't know how to do that.");

    const { list, reply } = addItems(shopping, p.add || '');
    if (list === shopping) return text(reply);
    // Only save if nobody else saved in between; otherwise read again and redo the add
    let q = admin.from('user_data').update({ kitchen_shopping: list, updated_at: new Date().toISOString() }).eq('user_id', row.user_id);
    q = row.updated_at == null ? q.is('updated_at', null) : q.eq('updated_at', row.updated_at);
    const { data: saved, error: saveErr } = await q.select('updated_at');
    if (saveErr) return text("Sorry, I couldn't save that.");
    if (saved && saved.length) return text(reply);
  }
  return text("Sorry, the list was busy. Try again in a moment.");
});
