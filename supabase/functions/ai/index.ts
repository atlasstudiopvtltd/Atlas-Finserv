// Atlas FinServ AI: chat about your money, monthly review, statement reading.
// Signed-in, approved accounts only. Secret: ANTHROPIC_API_KEY.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const MODEL = "claude-opus-5-5";
const ADVISOR = `You are Atlas AI, the money advisor inside the Atlas FinServ app, used mostly in India (amounts in INR, use ₹ and lakh/crore where natural).
You get a JSON snapshot of the user's finances. Answer from those numbers: be specific, show the key arithmetic briefly, and say plainly when data is missing.
Keep answers short (under ~180 words unless asked for more), plain language, short paragraphs or "-" bullets, **bold** for key figures. No tables.
You are not a licensed adviser: for investments or tax, give general guidance and suggest a professional for big decisions.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json({ error: "AI is not set up yet (ANTHROPIC_API_KEY missing)" }, 500);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(jwt);
  if (!u?.user) return json({ error: "not signed in" }, 401);
  const { data: prof } = await admin.from("profiles").select("status").eq("id", u.user.id).maybeSingle();
  if (prof && prof.status !== "approved") return json({ error: "account on hold" }, 403);

  let body: any = {};
  try { body = await req.json(); } catch { return json({ error: "bad request" }, 400); }
  const client = new Anthropic({ apiKey: key });
  const ctx = JSON.stringify(body.context ?? {}).slice(0, 40000);
  const base = { model: MODEL, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } as const;
  const text = (r: any) => (r.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim();

  try {
    if (body.task === "chat") {
      const msgs = (Array.isArray(body.messages) ? body.messages : []).slice(-12)
        .filter((m: any) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
        .map((m: any) => ({ role: m.role, content: m.content.slice(0, 4000) }));
      if (!msgs.length || msgs[msgs.length - 1].role !== "user") return json({ error: "no question" }, 400);
      const r: any = await client.beta.messages.create({ ...base, max_tokens: 4000, output_config: { effort: "low" },
        system: ADVISOR + "\n\nUser's finances (JSON):\n" + ctx, messages: msgs } as any);
      if (r.stop_reason === "refusal") return json({ text: "I can't help with that one — try asking another way." });
      return json({ text: text(r) });
    }
    if (body.task === "review") {
      const r: any = await client.beta.messages.create({ ...base, max_tokens: 4000, output_config: { effort: "medium" },
        system: ADVISOR, messages: [{ role: "user", content: "Write my monthly money review from this snapshot. Three short sections with bold headings: **What changed**, **Where money leaked**, **3 actions this month** (numbered, concrete, with amounts). Under 220 words.\n\n" + ctx }] } as any);
      return json({ text: text(r) });
    }
    if (body.task === "parse") {
      const src = String(body.text ?? "").slice(0, 60000);
      if (!src.trim()) return json({ rows: [] });
      const r: any = await client.beta.messages.create({ ...base, max_tokens: 16000, output_config: { effort: "low", format: { type: "json_schema", schema: {
          type: "object", additionalProperties: false, required: ["rows"],
          properties: { rows: { type: "array", items: { type: "object", additionalProperties: false, required: ["date", "desc", "amount", "dir", "category"],
            properties: { date: { type: "string", description: "YYYY-MM-DD" }, desc: { type: "string" }, amount: { type: "number" },
              dir: { type: "string", enum: ["in", "out"] },
              category: { type: "string", enum: ["Food & dining", "Groceries", "Fuel", "Transport", "Shopping", "Bills & utilities", "Rent", "Health", "Education", "Entertainment", "Business", "Family", "Other"] } } } } } } } },
        system: "Extract every bank transaction from the text (a bank statement or bank SMS messages). Amount is positive; dir is 'out' for money leaving the account, 'in' for money coming in. Skip balances, totals and opening/closing lines. desc: short merchant or payee name. Today is " + new Date().toISOString().slice(0, 10) + ".",
        messages: [{ role: "user", content: src }] } as any);
      try { return json(JSON.parse(text(r))); } catch { return json({ rows: [] }); }
    }
    return json({ error: "unknown task" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message ?? "AI error" }, 502);
  }
});
