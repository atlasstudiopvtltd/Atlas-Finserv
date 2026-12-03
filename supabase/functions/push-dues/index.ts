// Daily due-date push notifications. Run once a day by pg_cron (see migration).
// Reads each subscribed account's saved data, finds dues 2 days out, 1 day out and today,
// and sends a Web Push. Keys live in the server-only table public.app_secrets
// (vapid_public_key, vapid_private_key, cron_secret).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const fmt = (n: number) => "₹" + Math.round(n || 0).toLocaleString("en-IN");
const day0 = () => { const d = new Date(Date.now() + 5.5 * 3600e3); d.setUTCHours(0, 0, 0, 0); return d; }; // IST midnight (as UTC date)
const ymd = (s?: string) => { if (!s) return null; const d = new Date(s.slice(0, 10) + "T00:00:00Z"); return isNaN(+d) ? null : d; };
function nextDom(dom: number, t: Date) {
  if (!dom) return null; let d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), Math.min(dom, 28)));
  if (d < t) d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, Math.min(dom, 28))); return d;
}
function dues(db: any) {
  const t = day0(), out: { name: string; amount: number; days: number }[] = [];
  const add = (name: string, amount: number, d: Date | null) => { if (!d) return; const days = Math.round((+d - +t) / 864e5); if (days >= 0 && days <= 2) out.push({ name, amount, days }); };
  (db.loans || []).filter((l: any) => !l.closed).forEach((l: any) => add(l.name, l.balance, ymd(l.dueDate)));
  (db.emis || []).forEach((e: any) => add(e.name + " EMI", e.amount, e.dueDate ? ymd(e.dueDate) : nextDom(+e.emiDay || +e.day || 0, t)));
  (db.cards || []).forEach((c: any) => add(c.name + " bill", c.balance, nextDom(+c.dueDay || 0, t)));
  (db.subs || []).filter((s: any) => s.freq === "monthly" || s.freq === "bill").forEach((s: any) => add(s.name, s.amount, nextDom(+s.day || 0, t)));
  (db.renewals || []).forEach((r: any) => add(r.name + " renewal", r.amount, ymd(r.expiry)));
  return out.sort((a, b) => a.days - b.days);
}

Deno.serve(async (req) => {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data: sec } = await admin.from("app_secrets").select("name,value");
  const K = Object.fromEntries((sec || []).map((r: any) => [r.name, r.value]));
  if (!K.cron_secret || req.headers.get("x-cron-secret") !== K.cron_secret) return new Response("forbidden", { status: 403 });
  webpush.setVapidDetails("mailto:atlasstudiopvtltd@gmail.com", K.vapid_public_key, K.vapid_private_key);
  const { data: subs } = await admin.from("push_subs").select("id,user_id,sub");
  let sent = 0;
  const byUser = new Map<string, any[]>();
  (subs || []).forEach((s: any) => byUser.set(s.user_id, [...(byUser.get(s.user_id) || []), s]));
  for (const [uid, list] of byUser) {
    const { data: st } = await admin.from("atlas_state").select("data").eq("user_id", uid).maybeSingle();
    const d = st ? dues(st.data) : [];
    if (!d.length) continue;
    const when = (n: number) => (n === 0 ? "today" : n === 1 ? "tomorrow" : "in 2 days");
    const title = d.length === 1 ? `${d[0].name} due ${when(d[0].days)}` : `${d.length} payments due soon`;
    const body = d.slice(0, 4).map((x) => `${x.name} · ${fmt(x.amount)} · ${when(x.days)}`).join("\n");
    for (const s of list) {
      try { await webpush.sendNotification(s.sub, JSON.stringify({ title, body, url: "/?v=calendar" })); sent++; }
      catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await admin.from("push_subs").delete().eq("id", s.id); }
    }
  }
  return new Response(JSON.stringify({ ok: true, sent }), { headers: { "Content-Type": "application/json" } });
});
